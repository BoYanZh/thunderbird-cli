import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli } from './support.mjs';

const linux = { skip: process.platform !== 'linux' };
const hostName = 'org.thunderbird_cli.host.json';
async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), "tb-test-' isolated-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), TB_HOME: '' };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    return { status: result.status, ...JSON.parse(result.stdout) };
  };
  return { dir, run, home: join(dir, '.thunderbird-cli') };
}

test('Linux setup and registration are separate, private, and never replace another install', linux, async t => {
  const { dir, home, run } = await sandbox(t);
  const reg = join(dir, '.mozilla/native-messaging-hosts', hostName);
  assert.deepEqual(run('setup'), { status: 0, ok: true, data: { home, registered: false, installed: false } });
  await assert.rejects(lstat(reg), { code: 'ENOENT' });
  assert.equal((await lstat(home)).mode & 0o777, 0o700);
  const files = ['ca.pem', 'client-key.pem', 'client.pem', 'config.json', 'native-host.json', 'native-host.sh', 'server-key.pem', 'server.pem'];
  assert.deepEqual((await readdir(home)).sort(), files);
  for (const name of files) assert.equal((await lstat(join(home, name))).mode & 0o777, name === 'native-host.sh' ? 0o700 : 0o600);
  const ca = await readFile(join(home, 'ca.pem'), 'utf8');
  assert.equal(run('setup').code, 'SETUP_FAILED');
  assert.equal(await readFile(join(home, 'ca.pem'), 'utf8'), ca);
  assert.deepEqual(run('register-host'), { status: 0, ok: true, data: { home, registered: true, manifest: reg } });
  assert.equal(run('register-host').status, 0);
  const other = join(dir, 'other');
  assert.equal(run('setup', '--home', other).status, 0);
  assert.equal(run('register-host', '--home', other).code, 'REGISTER_FAILED');
  assert.equal(await readlink(reg), join(home, 'native-host.json'));
});

test('Linux registration reports an existing higher-priority XDG manifest', linux, async t => {
  const { dir, run } = await sandbox(t);
  assert.equal(run('setup').status, 0);
  const preferred = join(dir, 'config/mozilla/native-messaging-hosts');
  await mkdir(preferred, { recursive: true });
  await writeFile(join(preferred, hostName), '{}');
  assert.equal(run('register-host').code, 'REGISTER_FAILED');
  await assert.rejects(lstat(join(dir, '.mozilla/native-messaging-hosts', hostName)), { code: 'ENOENT' });
});
