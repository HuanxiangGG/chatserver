import multer from 'multer';
import { fileTypeFromBuffer } from 'file-type';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import type { Response } from 'express';
import { config, HttpError } from './context.js';

const storage: multer.StorageEngine = {
  _handleFile(req, file, done) {
    const controller = new AbortController(), abort = () => controller.abort();
    req.once('aborted', abort);
    let filepath = '';
    void (async () => {
      const directory = path.join(config.uploadDir, '.pending');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      filepath = path.join(directory, randomUUID());
      if (req.aborted) controller.abort();
      const output = createWriteStream(filepath, { flags: 'wx', mode: 0o600 });
      await pipeline(file.stream, output, { signal: controller.signal });
      done(null, { path: filepath, destination: directory, filename: path.basename(filepath), size: output.bytesWritten });
    })().catch(async error => {
      if (filepath) await unlink(filepath).catch(() => undefined);
      done(error);
    }).finally(() => req.off('aborted', abort));
  },
  _removeFile(_req, file, done) {
    unlink(file.path).then(() => done(null), error => done(error.code === 'ENOENT' ? null : error));
  },
};
const multipart = multer({ storage, limits: { files: 1, fields: 0, parts: 1 }, preservePath: true });
export const upload = {
  single(field: string) {
    const parse = multipart.single(field);
    const middleware: import('express').RequestHandler = (req, res, next) => {
      // Idle timeout, not a total duration limit: slow large uploads keep streaming.
      req.setTimeout(300000);
      parse(req, res, next);
    };
    return middleware;
  },
};
const inlineImages = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export async function storeUpload(file: Express.Multer.File | undefined) {
  if (!file) throw new HttpError(400, '请选择文件');
  let filepath = file.path;
  try {
    const decoded = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const filename = (Buffer.from(decoded, 'utf8').toString('latin1') === file.originalname ? decoded : file.originalname).normalize('NFC');
    if (!filename || filename.length > 180 || /[\\/\x00-\x1f\x7f]/.test(filename) || filename === '.' || filename === '..')
      throw new HttpError(400, '不安全的文件名');
    const handle = await open(filepath, 'r');
    let actual: Awaited<ReturnType<typeof fileTypeFromBuffer>>;
    try {
      const sample = Buffer.alloc(8192), read = await handle.read(sample, 0, sample.length, 0);
      actual = await fileTypeFromBuffer(sample.subarray(0, read.bytesRead)).catch(() => undefined);
    } finally { await handle.close(); }
    // Never trust the multipart MIME. Active/unknown files are download-only.
    const mimeType = actual && (inlineImages.has(actual.mime) || actual.mime === 'application/pdf') ? actual.mime : 'application/octet-stream';
    const storageKey = randomUUID() + '.' + (actual?.ext && /^[a-z0-9]+$/.test(actual.ext) ? actual.ext : 'bin');
    const destination = path.join(config.uploadDir, storageKey);
    await rename(filepath, destination); filepath = destination; file.path = destination;
    return { filename, mimeType, size: file.size, storageKey, filepath };
  } catch (error) { await unlink(filepath).catch(() => undefined); throw error; }
}
export function sendAttachment(res: Response, attachment: { storageKey: string; filename: string; mimeType: string }) {
  if (!/^[a-f0-9-]+\.[a-z0-9]+$/.test(attachment.storageKey)) throw new HttpError(404, '文件不存在');
  const inline = inlineImages.has(attachment.mimeType);
  res.setHeader('Content-Type', inline || attachment.mimeType === 'application/pdf' ? attachment.mimeType : 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="download"; filename*=UTF-8''${encodeURIComponent(attachment.filename).replace(/'/g, '%27')}`);
  res.sendFile(attachment.storageKey, { root: path.resolve(config.uploadDir), dotfiles: 'deny' }, error => {
    if (error && !res.headersSent) res.status(404).json({ error: '文件不存在' });
  });
}
