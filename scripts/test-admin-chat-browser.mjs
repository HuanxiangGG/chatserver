// Real local accounts, messages and uploads; never point this suite at production.
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { PrismaClient } from '@prisma/client';
import { createTestPng } from './browser-fixtures.mjs';
const base = new URL(process.env.UI_TEST_BASE_URL || 'http://localhost:5173');
assert(['localhost', '127.0.0.1'].includes(base.hostname) && base.protocol === 'http:');
assert(new URL(process.env.DATABASE_URL || 'postgresql://invalid/unsafe').pathname.endsWith('_test'));
const output = new URL('../test-results/browser/admin-chat/', import.meta.url);
await mkdir(output, { recursive: true, mode: 0o700 });
async function api(path, method = 'GET', body, actor) {
  const response = await fetch(base.origin + '/api' + path, { method, headers: {
    Origin: base.origin, ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...(actor ? { Cookie: actor.cookie, 'X-CSRF-Token': actor.csrfToken } : {}),
  }, body: body ? JSON.stringify(body) : undefined });
  assert(response.ok, method + ' local endpoint: HTTP ' + response.status);
  return { ...await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] || actor?.cookie };
}
const prefix = 'ac' + randomBytes(4).toString('hex');
const register = name => api('/auth/register', 'POST', { username: prefix + name, displayName: name,
  email: prefix + name + '@example.test', password: 'Review-' + randomUUID() + '-A8!' });
const owner = await register('owner'), member = await register('member'), admin = await register('admin');
const prisma = new PrismaClient();
try { await prisma.user.update({ where: { id: admin.user.id }, data: { role: 'ADMIN' } }); } finally { await prisma.$disconnect(); }
const friendship = await api('/friend-requests', 'POST', { userId: member.user.id }, owner);
await api('/friend-requests/' + friendship.id + '/respond', 'POST', { accept: true }, member);
const direct = await api('/conversations/direct', 'POST', { userId: member.user.id }, owner);
const group = await api('/conversations/group', 'POST', { name: 'Browser review group', userIds: [member.user.id] }, owner);
const server = await api('/servers', 'POST', { name: 'Browser review community' }, owner);
const invitation = await api('/servers/' + server.id + '/invites', 'POST', { hours: 1, maxUses: 2 }, owner);
await api('/invites/' + invitation.token + '/join', 'POST', {}, member);
const detail = await api('/servers/' + server.id, 'GET', undefined, owner), expected = [];
async function send(actor, conversationId, content) {
  const m = await api('/conversations/' + conversationId + '/messages', 'POST', { content, clientId: randomUUID() }, actor);
  expected.push(m.id); return m;
}
for (let i = 0; i < 32; i++) await send(i % 2 ? member : owner, direct.id, prefix + ' message ' + i);
await send(member, group.id, prefix + ' group message');
await send(owner, detail.channels[0].conversationId, prefix + ' channel message');
const ticket = await api('/servers/' + server.id + '/tickets', 'POST', { subject: 'Owner-only review ticket', category: 'SUPPORT', content: prefix + ' private ticket', ownerOnly: true, clientId: randomUUID() }, member);
expected.push((await api('/conversations/' + ticket.conversationId + '/messages', 'GET', undefined, member)).messages[0]?.id);
await api('/servers/' + server.id + '/ticket-settings', 'PATCH', { privateTicketsEnabled: true, guestTicketsEnabled: true }, owner);
const guest = await api('/guest/' + server.id + '/tickets', 'POST', { displayName: 'Browser visitor', subject: 'Visitor review ticket', content: prefix + ' guest ticket',
  recoveryCode: randomBytes(32).toString('hex'), ownerOnly: true, clientId: randomUUID() });
const guestMessages = await api('/conversations/' + guest.ticket.conversationId + '/messages', 'GET', undefined, owner);
expected.push(guestMessages.messages[0]?.id);
assert(expected.every(Boolean));
const results = [];
async function context(browser, actor, width, lang, theme) {
  await api('/users/me/appearance', 'PUT', { mode: theme, accent: 'indigo', density: 'comfortable', fontSize: 16, animations: false }, actor);
  const c = await browser.newContext({ viewport: { width, height: width < 640 ? 844 : 960 }, isMobile: width < 640, hasTouch: width < 640, colorScheme: theme, reducedMotion: 'reduce' });
  const index = actor.cookie.indexOf('=');
  await c.addCookies([{ name: actor.cookie.slice(0, index), value: actor.cookie.slice(index + 1), url: base.origin, httpOnly: true, sameSite: 'Lax' }]);
  await c.addInitScript(({ lang }) => localStorage.setItem('harbor.language', lang), { lang });
  const page = await c.newPage(), errors = [];
  page.setDefaultTimeout(20000); page.on('pageerror', error => errors.push(error.name));
  return { c, page, errors };
}
const uploadBrowser = await chromium.launch();
try {
  const { c, page, errors } = await context(uploadBrowser, member, 390, 'zh-CN', 'dark');
  try {
    await page.goto(base.origin + '/chat/' + direct.id);
    const input = page.locator('.composer textarea'); await input.waitFor();
    assert.equal(await page.locator('.composer input[type=file]').getAttribute('accept'), null);
    const files = [
      { name: 'large.backup', mimeType: 'application/octet-stream', buffer: Buffer.alloc(11 * 1024 * 1024 + 37, 0x61) },
      { name: 'page.html', mimeType: 'text/html', buffer: Buffer.from('<script>window.uploadExecuted=true</script>') },
      { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
      { name: 'photo.png', mimeType: 'image/png', buffer: createTestPng() },
    ];
    await page.locator('.composer input[type=file]').setInputFiles(files);
    assert.equal(await page.locator('.pending-media-item').count(), 4);
    await input.fill(prefix + ' browser upload');
    const posted = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/conversations/' + direct.id + '/messages') && r.status() === 201);
    await input.press('Enter'); const response = await posted, message = await response.json(); expected.push(message.id);
    assert.equal(message.attachments.length, 4);
    assert.equal(message.attachments.find(a => a.filename === 'large.backup').size, files[0].buffer.length);
    await page.waitForFunction(() => document.querySelector('.composer textarea')?.value === '');
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    for (const a of message.attachments.filter(a => a.mimeType === 'application/octet-stream')) {
      const response = await c.request.get(base.origin + '/api/uploads/' + a.id);
      assert.equal(response.status(), 200); assert.match(response.headers()['content-disposition'], /^attachment/);
      assert.match(response.headers()['content-security-policy'], /sandbox/);
    }
    assert.equal(await page.evaluate(() => !!window.uploadExecuted), false);
    await page.locator('.attachment-thumbnail img').last().evaluate(img => img.decode());
    await page.screenshot({ path: new URL('mobile-arbitrary-upload.png', output).pathname, animations: 'disabled' });
    assert.deepEqual(errors, []); results.push({ name: 'real-mobile-chat-upload', files: 4, largestBytes: files[0].buffer.length, focusRetained: true, downloadOnlyActiveContent: true });
  } finally { await c.close(); }
} finally { await uploadBrowser.close(); }

const matrix = [
  { width: 1440, lang: 'zh-CN', theme: 'dark' }, { width: 360, lang: 'zh-CN', theme: 'dark' },
  { width: 390, lang: 'en', theme: 'light' }, { width: 768, lang: 'en', theme: 'dark' },
  { width: 1440, lang: 'en', theme: 'light' },
];
for (const [engine, browserType] of Object.entries({ chromium, webkit })) {
  const browser = await browserType.launch();
  try { for (const variant of matrix) {
    const { width, lang, theme } = variant, name = [engine, width, lang, theme].join('-');
    const { c, page, errors } = await context(browser, admin, width, lang, theme);
    try {
      await page.goto(base.origin + '/admin');
      await page.locator('.page-tabs').getByRole('button', { name: lang === 'en' ? 'Chat records' : '聊天记录', exact: true }).click();
      await page.locator('.admin-chat-filters input[name=q]').fill(prefix);
      await page.locator('.admin-chat-filters button').click();
      await page.locator('.admin-chat-message').first().waitFor();
      assert.equal(await page.locator('.admin-chat-message').count(), 30);
      assert.equal(await page.locator('.admin-chat input[name=reason]').count(), 0);
      await page.locator('.admin-chat-results > button').click();
      await page.waitForFunction(count => document.querySelectorAll('.admin-chat-message').length === count, expected.length);
      const ids = await page.locator('.admin-chat-message').evaluateAll(elements => elements.map(el => el.dataset.messageId));
      assert.equal(new Set(ids).size, ids.length); assert.deepEqual(new Set(ids), new Set(expected));
      await page.getByText('Owner-only review ticket', { exact: false }).waitFor();
      await page.getByText('Visitor review ticket', { exact: false }).waitFor();
      const preview = page.locator('.admin-chat .attachment-thumbnail').first(); await preview.click();
      await page.getByRole('dialog').locator('.attachment-lightbox img').evaluate(img => img.decode());
      await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });
      assert.equal(await preview.evaluate(el => el === document.activeElement), true);
      await page.screenshot({ path: new URL(name + '.png', output).pathname, animations: 'disabled' });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), name + ' overflow');
      await page.locator('input[name=sender]').fill('Browser visitor');
      await page.locator('.admin-chat-filters button').click();
      await page.waitForFunction(() => document.querySelectorAll('.admin-chat-message').length === 1);
      assert.match(await page.locator('.admin-chat-message').innerText(), /guest ticket/);
      await page.locator('input[name=sender]').fill('');
      await page.locator('input[name=q]').fill(prefix + ' absent');
      await page.locator('.admin-chat-filters button').click();
      await page.locator('.admin-chat-results .empty').waitFor();
      await page.locator('input[name=q]').fill(prefix);
      await page.route('**/api/admin/chat/messages?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"服务暂时不可用，请稍后重试"}' }), { times: 1 });
      await page.locator('.admin-chat-filters button').click();
      await page.locator('.admin-chat .error-box button').click();
      await page.locator('.admin-chat-message').first().waitFor();
      await page.locator('.page-tabs').getByRole('button', { name: lang === 'en' ? 'Audit log' : '操作日志', exact: true }).click();
      await page.locator('.audit-row h3').filter({ hasText: lang === 'en' ? 'Reviewed chat records' : '查阅聊天记录' }).first().waitFor();
      assert.deepEqual(errors, []); results.push({ name, pagination: true, privateAndGuestTickets: true, attachmentPreview: true, emptyAndRetry: true, localizedAudit: true, overflow: false, browserSimulation: true });
    } catch (error) {
      await page.screenshot({ path: new URL('failure-' + name + '.png', output).pathname }).catch(() => {});
      throw error;
    } finally { await c.close(); }
  } } finally { await browser.close(); }
}
await writeFile(new URL('results.json', output), JSON.stringify(results, null, 2), { mode: 0o600 });
console.log('Admin review and arbitrary uploads browser acceptance: ' + results.length + ' scenarios passed (Chromium/WebKit simulation).');
