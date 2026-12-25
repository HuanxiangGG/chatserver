// End-to-end acceptance through Nginx. Use only a disposable test deployment.
import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { io } from 'socket.io-client';
const base = process.env.SMOKE_URL || 'http://localhost:8080';
const origin = process.env.SMOKE_ORIGIN || new URL(base).origin;
const prefix = 'smoke_' + randomBytes(5).toString('hex'), password = randomBytes(24).toString('hex');
async function call(path, method = 'GET', body, account) {
  const response = await fetch(base + '/api' + path, { method,
    headers: { Origin: origin, 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json',
      ...(account ? { Cookie: account.cookie, 'X-CSRF-Token': account.csrfToken } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw Error('Acceptance request ' + method + ' local endpoint returned ' + response.status);
  return { ...await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] || account?.cookie };
}
const register = suffix => call('/auth/register', 'POST', { username: prefix + '_' + suffix, email: prefix + '_' + suffix + '@example.test', displayName: 'CI ' + suffix, password });
let socket;
function delivered() {
  return new Promise((resolve, reject) => {
    const listener = data => { clearTimeout(timeout); resolve(data); };
    const timeout = setTimeout(() => { socket.off('message:new', listener); reject(Error('Nginx WebSocket message timeout')); }, 10000);
    socket.once('message:new', listener);
  });
}
try {
  if (!(await fetch(base)).ok) throw Error('Frontend is unavailable');
  await call('/health');
  const a = await register('a'), b = await register('b');
  const request = await call('/friend-requests', 'POST', { userId: b.user.id }, a);
  await call('/friend-requests/' + request.id + '/respond', 'POST', { accept: true }, b);
  const conversation = await call('/conversations/direct', 'POST', { userId: b.user.id }, a);
  socket = io(base, { transports: ['websocket'], reconnection: false, auth: { csrfToken: b.csrfToken }, extraHeaders: { Origin: origin, Cookie: b.cookie }, autoConnect: false });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Nginx WebSocket connect timeout')), 10000);
    socket.once('connect', () => { clearTimeout(timeout); resolve(); });
    socket.once('connect_error', () => { clearTimeout(timeout); reject(Error('Nginx WebSocket authentication failed')); });
    socket.connect();
  });
  const first = delivered();
  const sent = await call('/conversations/' + conversation.id + '/messages', 'POST', { content: 'Nginx + database + WebSocket acceptance', clientId: randomUUID() }, a);
  if ((await first).id !== sent.id) throw Error('Message persistence/broadcast mismatch');
  await call('/conversations/' + conversation.id + '/read', 'POST', { messageId: sent.id }, b);

  // An unknown-length multipart request proves both size and buffering settings through Nginx.
  const size = 12 * 1024 * 1024 + 37, boundary = 'harbor-' + randomUUID(), chunk = Buffer.alloc(65536, 0x61);
  async function* multipart() {
    yield Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="large.backup"\r\nContent-Type: application/octet-stream\r\n\r\n');
    for (let remaining = size; remaining > 0; remaining -= Math.min(remaining, chunk.length)) yield chunk.subarray(0, Math.min(remaining, chunk.length));
    yield Buffer.from('\r\n--' + boundary + '--\r\n');
  }
  const upload = await fetch(base + '/api/uploads?conversationId=' + conversation.id, { method: 'POST', duplex: 'half', body: Readable.from(multipart()),
    headers: { Origin: origin, 'X-Forwarded-Proto': 'https', Cookie: a.cookie, 'X-CSRF-Token': a.csrfToken, 'Content-Type': 'multipart/form-data; boundary=' + boundary } });
  if (upload.status !== 201) throw Error('Nginx chunked upload returned ' + upload.status);
  const file = await upload.json();
  if (file.size !== size || file.mimeType !== 'application/octet-stream') throw Error('Chunked file metadata mismatch');
  const second = delivered(), linked = await call('/conversations/' + conversation.id + '/messages', 'POST', { content: 'Chunked large file', attachmentIds: [file.id], clientId: randomUUID() }, a);
  if ((await second).id !== linked.id) throw Error('Attachment message broadcast mismatch');
  const download = await fetch(base + '/api/uploads/' + file.id, { headers: { Cookie: b.cookie, 'X-Forwarded-Proto': 'https' } });
  if (!download.ok || !download.headers.get('content-disposition')?.startsWith('attachment')) throw Error('Nginx attachment download failed');
  let bytes = 0; for await (const part of download.body) bytes += part.length;
  if (bytes !== size) throw Error('Nginx download byte count mismatch');
  const relay = await call('/conversations/group', 'POST', { name: 'CI file relay', userIds: [b.user.id] }, a);
  const forwarded = await call('/conversations/' + relay.id + '/forward', 'POST', { sourceIds: [linked.id], clientId: randomUUID(), mode: 'copy' }, a);
  const copy = forwarded.messages[0]?.attachments[0];
  if (!copy || copy.id === file.id || copy.size !== size) throw Error('Large attachment forwarding failed');
  const forwardedDownload = await fetch(base + '/api/uploads/' + copy.id, { headers: { Cookie: b.cookie, 'X-Forwarded-Proto': 'https' } });
  if (!forwardedDownload.ok) throw Error('Forwarded attachment permissions failed');
  let copiedBytes = 0; for await (const part of forwardedDownload.body) copiedBytes += part.length;
  if (copiedBytes !== size) throw Error('Forwarded attachment byte count mismatch');
  await call('/auth/logout', 'POST', {}, a); await call('/auth/logout', 'POST', {}, b);
  console.log('HTTP + WebSocket acceptance passed, including a real 12 MiB chunked upload/download and file forwarding through Nginx.');
} finally { socket?.disconnect(); }
