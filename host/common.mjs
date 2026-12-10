import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
export const MAX_FRAME = 900 * 1024;
export const MAX_REQUEST = 512 * 1024;
export const EXTENSION_ID = 'tb-safe@local.invalid';
export const fault = (code, message = code) => Object.assign(new Error(message), { code });
export async function readBounded(path, max) {
  if ((await stat(path)).size > max) throw fault('TOO_LARGE');
  const bytes = await readFile(path);
  if (bytes.length > max) throw fault('TOO_LARGE');
  return bytes;
}
export async function credentials(home, role) {
  const config = JSON.parse(await readBounded(join(home, 'config.json'), 4096));
  if (config.version !== 1 || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) throw fault('CONFIG_INVALID');
  return { port: config.port, ca: await readBounded(join(home, 'ca.pem'), 16384),
    cert: await readBounded(join(home, `${role}.pem`), 16384),
    key: await readBounded(join(home, `${role}-key.pem`), 16384), minVersion: 'TLSv1.3' };
}
export function encodeFrame(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (!bytes.length || bytes.length > MAX_FRAME) throw fault('TOO_LARGE');
  const header = Buffer.alloc(4); header.writeUInt32LE(bytes.length);
  return Buffer.concat([header, bytes]);
}
