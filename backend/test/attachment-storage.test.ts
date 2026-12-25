import { afterAll, beforeAll, expect, it } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtemp, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { hash } from 'bcryptjs';

const db = process.env.TEST_DATABASE_URL, cache = process.env.TEST_REDIS_URL;
if (!db || !new URL(db).pathname.endsWith('_test') || !cache || new URL(cache).pathname !== '/9') throw Error('Dedicated test database and Redis /9 required');
Object.assign(process.env, { DATABASE_URL: db, REDIS_URL: cache, NODE_ENV: 'test', APP_ORIGIN: 'https://chat.6hx9.com', COOKIE_SECURE: 'false' });
let root: string, app: ReturnType<typeof express>, server: Server, prisma: any, redis: any, storeUpload: any;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'harbor-stream-test-'));
  process.env.UPLOAD_DIR = root;
  const storage = await import('../src/attachment-storage.js'); storeUpload = storage.storeUpload;
  ({ prisma, redis } = await import('../src/context.js'));
  app = express();
  app.post('/file', storage.upload.single('file'), async (req, res, next) => {
    try {
      expect(req.file?.buffer).toBeUndefined();
      const { filepath, ...data } = await storeUpload(req.file);
      res.status(201).json(data);
    } catch (error) { next(error); }
  });
  app.use((error: any, _req: any, res: any, _next: any) => {
    if (!res.destroyed) res.status(error.status || 400).json({ error: 'Upload rejected' });
  });
  server = createServer(app); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  server?.closeAllConnections();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  await prisma?.$disconnect(); redis?.disconnect();
  if (root) await rm(root, { recursive: true, force: true });
});
it('streams arbitrary content above the former 10 MiB limit without a memory-storage buffer', async () => {
  const contents = Buffer.alloc(11 * 1024 * 1024 + 19, 0x61);
  const r = await request(app).post('/file').attach('file', contents, { filename: 'archive.unknown', contentType: 'image/png' });
  expect(r.status).toBe(201); expect(r.body.size).toBe(contents.length);
  expect(r.body.mimeType).toBe('application/octet-stream');
  expect(await readFile(path.join(root, r.body.storageKey))).toEqual(contents);
  expect((await stat(path.join(root, r.body.storageKey))).mode & 0o777).toBe(0o600);
  expect(await readdir(path.join(root, '.pending'))).toEqual([]);
});
it('accepts zero-byte files and removes rejected path-bearing names', async () => {
  const empty = await request(app).post('/file').attach('file', Buffer.alloc(0), 'empty.txt');
  expect(empty.status).toBe(201); expect(empty.body.size).toBe(0);
  const bad = await request(app).post('/file').set('Content-Type', 'multipart/form-data; boundary=invalidname')
    .send('--invalidname\r\nContent-Disposition: form-data; name="file"; filename="../unsafe.txt"\r\nContent-Type: text/plain\r\n\r\nx\r\n--invalidname--\r\n');
  expect(bad.status).toBe(400); expect(await readdir(path.join(root, '.pending'))).toEqual([]);
});
it('removes a partial streamed file when the client disconnects', async () => {
  const boundary = 'harbor-abort-test';
  const port = (server.address() as any).port;
  const client = httpRequest({ host: '127.0.0.1', port, path: '/file', method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary } });
  client.on('error', () => undefined);
  client.write('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="unfinished.bin"\r\nContent-Type: application/octet-stream\r\n\r\n');
  client.write(Buffer.alloc(1024 * 1024));
  for (let i = 0; i < 100 && !(await readdir(path.join(root, '.pending'))).length; i++) await delay(10);
  expect((await readdir(path.join(root, '.pending'))).length).toBe(1);
  client.destroy();
  for (let i = 0; i < 100 && (await readdir(path.join(root, '.pending'))).length; i++) await delay(10);
  expect(await readdir(path.join(root, '.pending'))).toEqual([]);
});
it('stores exact byte metadata beyond 2 GiB using a sparse file, without allocating or transferring gigabytes', async () => {
  const directory = path.join(root, '.pending'); await mkdir(directory, { recursive: true });
  const pending = path.join(directory, 'sparse-test');
  const handle = await open(pending, 'wx', 0o600), size = 3 * 1024 ** 3 + 17;
  try { await handle.truncate(size); } finally { await handle.close(); }
  const { filepath, ...data } = await storeUpload({ path: pending, size, originalname: 'large.backup' });
  const name = 'storage_' + randomUUID().replaceAll('-', '').slice(0,12);
  const owner = await prisma.user.create({ data: { username: name, email: name + '@example.test', displayName: 'Storage test', passwordHash: await hash(randomUUID(), 10) } });
  try {
    const row = await prisma.messageAttachment.create({ data: { ...data, ownerId: owner.id } });
    expect(row.size).toBe(size); expect((await stat(filepath)).size).toBe(size);
  } finally { await prisma.user.delete({ where: { id: owner.id } }); }
});
