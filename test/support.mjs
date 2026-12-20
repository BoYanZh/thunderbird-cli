import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
export const root = fileURLToPath(new URL('../', import.meta.url));
export const cli = join(root, 'cli/main.mjs');
export async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), process.platform === 'linux' ? "tb-test-' isolated-" : 'tb-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const home = join(dir, 'profile');
  const setup = spawnSync(process.execPath, [cli, 'setup', '--home', home, '--port', String(port)], { encoding: 'utf8' });
  if (setup.status !== 0) throw new Error(`setup failed: ${setup.stdout} ${setup.stderr}`);
  return { home, port, cert: name => readFile(join(home, name)) };
}
export async function runCliRaw(home, ...args) {
  const child = spawn(process.execPath, [cli, ...args, '--home', home]);
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const status = await new Promise(resolve => child.on('close', resolve));
  return { status, stdout, stderr };
}
export async function runCli(home, ...args) {
  const { status, stdout, stderr } = await runCliRaw(home, ...args);
  return { status, data: JSON.parse(stdout), stderr };
}
export function frame(value) {
  const json = Buffer.from(JSON.stringify(value));
  const length = Buffer.alloc(4); length.writeUInt32LE(json.length);
  return Buffer.concat([length, json]);
}
export async function host(t, home, respond = req => ({ id: req.id, ok: true, data: { status: 'synthetic-ready' } })) {
  const manifest = join(home, 'native-host.json');
  const child = process.platform === 'linux' ? spawn(join(home, 'native-host.sh'), [manifest, 'tb@local.invalid']) :
    spawn(process.execPath, [join(root, 'host/main.mjs'), '--home', home, manifest, 'tb@local.invalid']);
  t.after(async () => {
    if (child.exitCode === null) {
      const closed = new Promise(resolve => child.once('close', resolve));
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 2000);
      await closed; clearTimeout(timer);
    }
  });
  let buffer = Buffer.alloc(0), stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host startup timeout: ${stderr}`)), 10000);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`host exited ${code}: ${stderr}`)); });
    child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE() + 4) {
        const length = buffer.readUInt32LE();
        const message = JSON.parse(buffer.subarray(4, length + 4));
        buffer = buffer.subarray(length + 4);
        if (message.event === 'ready') { clearTimeout(timer); resolve(); }
        else { const reply = respond(message); if (reply) child.stdin.write(frame(reply)); }
      }
    });
  });
  return child;
}
