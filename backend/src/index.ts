import { mailConfiguration } from './recovery-mail.js';
import { createServer } from 'node:http';
import app from './app.js';
import { config, prisma, redis } from './context.js';
import { initRealtime, closeRealtime } from './realtime.js';

const server = createServer(app);
// Uploads stream for as long as data arrives; sockets still have an idle timeout.
server.requestTimeout = 0;
server.timeout = 30000;
server.headersTimeout = 15000;
async function start() {
  mailConfiguration();
  await prisma.$connect();
  await redis.ping();
  await initRealtime(server);
  server.listen(config.port, '0.0.0.0', () => console.info(`Harbor API listening on port ${config.port}`));
}
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  const force = setTimeout(() => process.exit(1), 8000);
  force.unref();
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  try {
    await closeRealtime();
  } catch {
    console.error('Realtime shutdown incomplete');
    process.exitCode = 1;
  }
  await closed;
  const released = await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  if (released.some(result => result.status === 'rejected')) {
    console.error('Shutdown resource cleanup failed');
    process.exitCode = 1;
  }
  clearTimeout(force);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
start().catch(() => { console.error('Startup failed; verify database, Redis, and environment configuration.'); process.exit(1); });
