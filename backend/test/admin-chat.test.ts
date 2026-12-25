import { beforeAll, afterAll, expect, it } from 'vitest';
import request from 'supertest';
import { randomBytes, randomUUID } from 'node:crypto';

const db = process.env.TEST_DATABASE_URL, cache = process.env.TEST_REDIS_URL;
if (!db || !new URL(db).pathname.endsWith('_test') || !cache || new URL(cache).pathname !== '/9') throw Error('Dedicated test database and Redis /9 required');
Object.assign(process.env, { DATABASE_URL: db, REDIS_URL: cache, NODE_ENV: 'test', APP_ORIGIN: 'https://chat.6hx9.com', COOKIE_SECURE: 'false', TRUST_PROXY: '0' });
const origin = 'https://chat.6hx9.com', prefix = 'ar' + randomBytes(4).toString('hex');
let app: any, prisma: any, redis: any, owner: any, member: any, staff: any, admin: any, server: any, direct: string, ticket: any, guest: any, file: any;
const call = (p: any, method: string, path: string, body?: unknown) => {
  const r = (request(app) as any)[method]('/api' + path).set('Origin', origin).set('Cookie', p?.cookie || '').set('X-CSRF-Token', p?.csrfToken || '');
  return body === undefined ? r : r.send(body);
};
async function register(name: string) {
  const r = await call(null, 'post', '/auth/register', { username: prefix + name, email: prefix + name + '@example.test', displayName: name, password: 'Review-Test-Only-12345!' });
  expect(r.status).toBe(201); return { ...r.body, cookie: r.headers['set-cookie'][0].split(';')[0] };
}
async function send(p: any, id: string, content: string, attachmentIds: string[] = []) {
  const r = await call(p, 'post', '/conversations/' + id + '/messages', { content, attachmentIds, clientId: randomUUID() });
  expect(r.status, JSON.stringify(r.body)).toBe(201); return r.body;
}
beforeAll(async () => {
  ({ default: app } = await import('../src/app.js')); ({ prisma, redis } = await import('../src/context.js'));
  const keys = await redis.keys('harbor:limit:*'); if (keys.length) await redis.del(...keys);
  owner = await register('owner'); member = await register('member'); staff = await register('staff'); admin = await register('admin');
  await prisma.user.update({ where: { id: admin.user.id }, data: { role: 'ADMIN' } });
  const f = await call(owner, 'post', '/friend-requests', { userId: member.user.id });
  await call(member, 'post', '/friend-requests/' + f.body.id + '/respond', { accept: true });
  direct = (await call(owner, 'post', '/conversations/direct', { userId: member.user.id })).body.id;
  const group = (await call(owner, 'post', '/conversations/group', { name: 'Review group', userIds: [member.user.id] })).body;
  server = (await call(owner, 'post', '/servers', { name: 'Review community' })).body;
  const invite = (await call(owner, 'post', '/servers/' + server.id + '/invites', { hours: 1, maxUses: 5 })).body;
  for (const person of [member, staff]) expect((await call(person, 'post', '/invites/' + invite.token + '/join', {})).status).toBe(200);
  expect((await call(owner, 'patch', '/servers/' + server.id + '/members/' + staff.user.id, { role: 'ADMIN' })).status).toBe(200);
  const detail = (await call(owner, 'get', '/servers/' + server.id)).body;
  await send(owner, direct, prefix + ' direct');
  await send(member, group.id, prefix + ' group');
  await send(owner, detail.channels[0].conversationId, prefix + ' channel');
  ticket = (await call(member, 'post', '/servers/' + server.id + '/tickets', { subject: 'Owner-only private subject', category: 'SUPPORT', content: prefix + ' private ticket', clientId: randomUUID(), ownerOnly: true })).body;
  expect(ticket.conversationId).toBeTruthy();
  await call(owner, 'patch', '/servers/' + server.id + '/ticket-settings', { privateTicketsEnabled: true, guestTicketsEnabled: true, adminTicketClaimEnabled: false });
  guest = (await call(null, 'post', '/guest/' + server.id + '/tickets', { displayName: 'Review guest', subject: 'Guest private subject', content: prefix + ' guest ticket', recoveryCode: randomBytes(32).toString('hex'), clientId: randomUUID(), ownerOnly: true })).body;
  expect(guest.ticket.conversationId).toBeTruthy();
  const u = await request(app).post('/api/uploads?conversationId=' + ticket.conversationId).set('Origin', origin).set('Cookie', member.cookie).set('X-CSRF-Token', member.csrfToken).attach('file', Buffer.from('Private attachment'), { filename: 'review.txt', contentType: 'text/plain' });
  expect(u.status).toBe(201); file = u.body;
  await send(member, ticket.conversationId, prefix + ' attachment', [file.id]);
});
afterAll(async () => { await prisma?.$disconnect(); redis?.disconnect(); });

it('limits every review endpoint to current site administrators, not community admins', async () => {
  for (const path of ['/admin/chat/messages', '/admin/chat/attachments/' + file.id]) {
    expect((await call(null, 'get', path)).status).toBe(401);
    expect((await call(member, 'get', path)).status).toBe(403);
    expect((await call(staff, 'get', path)).status).toBe(403);
  }
  expect((await call(admin, 'get', '/admin/chat/messages').set('Origin', 'https://untrusted.example')).status).toBe(403);
});
it('reviews real direct, group, channel, owner-only and guest ticket messages without a reason form', async () => {
  const r = await call(admin, 'get', '/admin/chat/messages?q=' + prefix);
  expect(r.status).toBe(200); expect(r.headers['cache-control']).toContain('no-store');
  expect(new Set(r.body.messages.map((m: any) => m.conversation.type))).toEqual(new Set(['DIRECT', 'GROUP', 'CHANNEL', 'TICKET']));
  expect(r.body.messages.some((m: any) => m.guestTicket?.guestName === 'Review guest')).toBe(true);
  expect(r.body.messages.some((m: any) => m.conversation.ticket?.subject === 'Owner-only private subject')).toBe(true);
  const serialized = JSON.stringify(r.body);
  for (const secret of ['recoveryHash', 'recoveryCode', 'tokenHash', 'passwordHash', 'csrfToken', 'storageKey', '@example.test']) expect(serialized).not.toContain(secret);
  const audit = await prisma.adminAction.findFirst({ where: { actorId: admin.user.id, action: 'CHAT_REVIEW' }, orderBy: { createdAt: 'desc' } });
  expect(audit.metadata.messageIds).toContain(r.body.messages[0].id);
  expect(JSON.stringify(audit)).not.toContain(prefix + ' direct');
});
it('paginates stably and validates keyword, sender, date and conversation filters', async () => {
  const all: string[] = []; let cursor = '';
  do {
    const r = await call(admin, 'get', '/admin/chat/messages?q=' + prefix + '&limit=1' + (cursor ? '&before=' + cursor : ''));
    expect(r.status).toBe(200); all.push(...r.body.messages.map((m: any) => m.id)); cursor = r.body.nextCursor;
  } while (cursor);
  expect(all.length).toBe(6); expect(new Set(all).size).toBe(all.length);
  const r = await call(admin, 'get', '/admin/chat/messages?' + new URLSearchParams({ q: prefix, sender: 'Review guest', type: 'TICKET', from: '2020-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' }));
  expect(r.body.messages).toHaveLength(1);
  expect((await call(admin, 'get', '/admin/chat/messages?conversationId=' + direct)).body.messages).toHaveLength(1);
  for (const query of ['q=x', 'limit=51', 'type=INVALID', 'before=missing', 'from=2100-01-01T00:00:00.000Z&to=2020-01-01T00:00:00.000Z']) expect((await call(admin, 'get', '/admin/chat/messages?' + query)).status).toBe(400);
});
it('downloads ticket attachments through an audited admin path without joining or marking read', async () => {
  const reads = await prisma.messageRead.count(), members = await prisma.conversationMember.count();
  const r = await call(admin, 'get', '/admin/chat/attachments/' + file.id);
  expect(r.status).toBe(200); expect(r.headers['content-disposition']).toMatch(/^attachment/); expect(r.headers['content-type']).toContain('application/octet-stream');
  expect(await prisma.adminAction.count({ where: { actorId: admin.user.id, action: 'CHAT_ATTACHMENT_REVIEW', targetId: file.id } })).toBe(1);
  expect((await call(admin, 'get', '/conversations/' + ticket.conversationId + '/messages')).status).toBe(403);
  expect((await call(staff, 'get', '/uploads/' + file.id)).status).toBe(403);
  expect(await prisma.messageRead.count()).toBe(reads); expect(await prisma.conversationMember.count()).toBe(members);
});
it('does not recover retracted contents or attachments and immediately respects revoked site privileges', async () => {
  const sent = await send(owner, direct, 'Retracted review');
  await call(owner, 'post', '/messages/' + sent.id + '/retract', {});
  const r = await call(admin, 'get', '/admin/chat/messages?conversationId=' + direct);
  const retracted = r.body.messages.find((m: any) => m.id === sent.id);
  expect(retracted.content).toBe(''); expect(retracted.attachments).toEqual([]);
  await prisma.user.update({ where: { id: admin.user.id }, data: { role: 'USER' } });
  expect((await call(admin, 'get', '/admin/chat/messages')).status).toBe(403);
  expect((await call(admin, 'get', '/admin/chat/attachments/' + file.id)).status).toBe(403);
});
