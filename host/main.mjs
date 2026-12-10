#!/usr/bin/env node
import { createServer } from 'node:https';
import { randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { credentials, encodeFrame, MAX_FRAME, MAX_REQUEST, EXTENSION_ID } from './common.mjs';

const pending = new Map();
let server, stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.res.destroy(); }
  pending.clear();
  server?.close(); server?.closeAllConnections();
  process.stdin.destroy();
  process.exitCode = 1;
}
function write(value) {
  if (stopping) return;
  try {
    if (!process.stdout.write(encodeFrame(value))) {
      // Bound the outstanding protocol queue; callers can query status after reconnecting.
      if (process.stdout.writableLength > MAX_FRAME * 2) shutdown();
    }
  } catch { shutdown(); }
}
function answer(res, status, value) {
  if (res.destroyed) return;
  let bytes;
  try { bytes = Buffer.from(JSON.stringify(value)); } catch { res.destroy(); return; }
  if (bytes.length > MAX_FRAME) { status = 502; bytes = Buffer.from('{"ok":false,"code":"TOO_LARGE","error":"Response too large"}'); }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(bytes);
}
try {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--home' || args[3] !== EXTENSION_ID) throw new Error('Invalid native launch');
  const manifest = join(args[1], 'native-host.json');
  const canonical = process.platform === 'linux' ? realpath : resolve;
  if (await canonical(args[2]) !== await canonical(manifest)) throw new Error('Invalid native launch');
  // argv is a consistency check, NOT authentication. Thunderbird enforces allowed_extensions.
  const tls = await credentials(args[1], 'server');
  server = createServer({ ...tls, requestCert: true, rejectUnauthorized: true, maxHeaderSize: 8192, handshakeTimeout: 5000 }, (req, res) => {
    if (!req.socket.authorized || req.headers.origin !== undefined || req.headers.host !== `127.0.0.1:${tls.port}`) {
      req.resume(); return answer(res, 403, { ok: false, code: 'FORBIDDEN', error: 'Forbidden' });
    }
    if (req.method !== 'POST' || req.url !== '/rpc' || req.headers['content-type'] !== 'application/json') {
      req.resume(); return answer(res, 400, { ok: false, code: 'INVALID_ARGS', error: 'Invalid request' });
    }
    if (pending.size >= 8) { req.resume(); return answer(res, 429, { ok: false, code: 'BUSY', error: 'Busy' }); }
    const chunks = []; let size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > MAX_REQUEST) req.destroy(); else chunks.push(chunk); });
    req.on('error', () => {});
    req.on('end', () => {
      if (stopping || pending.size >= 8) return answer(res, 503, { ok: false, code: 'BUSY', error: 'Busy' });
      let request;
      try {
        request = JSON.parse(Buffer.concat(chunks));
        if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(k => !['operation', 'params'].includes(k)) || typeof request.operation !== 'string') throw new Error();
      } catch { return answer(res, 400, { ok: false, code: 'INVALID_ARGS', error: 'Invalid request' }); }
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        answer(res, 504, { ok: false, code: 'OUTCOME_UNKNOWN', error: 'Timed out; query request status before taking further action' });
      }, 15000);
      pending.set(id, { res, timer });
      res.on('close', () => { const entry = pending.get(id); if (entry) { clearTimeout(entry.timer); pending.delete(id); } });
      write({ id, ...request });
    });
  });
  server.requestTimeout = 10000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
  server.maxConnections = 16;
  server.on('tlsClientError', () => {});
  server.on('error', () => { console.error('Native host could not listen'); shutdown(); });
  let buffer = Buffer.alloc(0);
  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE();
        if (!length || length > MAX_FRAME) throw new Error('Invalid frame');
        if (buffer.length < length + 4) break;
        const reply = JSON.parse(buffer.subarray(4, length + 4));
        buffer = buffer.subarray(length + 4);
        if (!reply || typeof reply.id !== 'string' || typeof reply.ok !== 'boolean') throw new Error('Invalid response');
        const entry = pending.get(reply.id);
        if (!entry) continue;
        clearTimeout(entry.timer); pending.delete(reply.id);
        const { id, ...value } = reply;
        answer(entry.res, 200, value);
      }
    } catch { console.error('Invalid native frame'); shutdown(); }
  });
  process.stdin.on('end', shutdown); process.stdin.on('error', shutdown); process.stdout.on('error', shutdown);
  server.listen(tls.port, '127.0.0.1', () => write({ event: 'ready', port: tls.port }));
} catch { console.error('Native host startup refused'); shutdown(); }
