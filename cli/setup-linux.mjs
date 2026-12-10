import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, lstat, mkdir, open, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { EXTENSION_ID, fault, readBounded } from '../host/common.mjs';

const NAME = 'org.thunderbird_cli.host';
const shellArg = value => "'" + value.replaceAll("'", "'\\''") + "'";
const json = value => JSON.stringify(value, null, 2) + '\n';

export async function setupLinux(home, port, host) {
  const umask = process.umask(0o077);
  let created = false;
  try {
    await mkdir(home, { mode: 0o700 });
    created = true;
    const openssl = (args, fd = 'ignore') => {
      const result = spawnSync('openssl', args, { cwd: home, stdio: ['ignore', 'pipe', 'pipe', fd], timeout: 10000 });
      if (result.status !== 0) throw fault('SETUP_FAILED', 'OpenSSL failed; install OpenSSL 3 and check its configuration');
      return result.stdout;
    };
    // OpenSSL x509 requires a reopenable key source. Unlink the file before writing the key.
    const keyPath = join(home, 'ca-signing');
    const keyFile = await open(keyPath, 'wx+', 0o600);
    try {
      await rm(keyPath);
      const caKey = openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc',
        '-sha256', '-days', '366', '-subj', '/CN=TB Local CA', '-keyout', '-', '-out', 'ca.pem',
        '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign']);
      try { await keyFile.writeFile(caKey); } finally { caKey.fill(0); }
      for (const [role, eku] of [['server', 'serverAuth'], ['client', 'clientAuth']]) {
        await writeFile(join(home, 'leaf.ext'), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,${eku}\n${role === 'server' ? 'subjectAltName=IP:127.0.0.1\n' : ''}`);
        openssl(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc',
          '-sha256', '-subj', `/CN=TB ${role}`, '-keyout', `${role}-key.pem`, '-out', 'leaf.csr']);
        openssl(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', '/proc/self/fd/3',
          '-sha256', '-days', '365', '-set_serial', `0x${randomBytes(16).toString('hex')}`, '-extfile', 'leaf.ext', '-out', `${role}.pem`], keyFile.fd);
      }
    } finally { await keyFile.close(); }
    for (const file of ['leaf.csr', 'leaf.ext']) await rm(join(home, file));
    const launcher = join(home, 'native-host.sh');
    await writeFile(launcher, `#!/bin/sh\nexec ${shellArg(process.execPath)} ${shellArg(host)} --home ${shellArg(home)} "$@"\n`, { mode: 0o700, flag: 'wx' });
    await writeFile(join(home, 'config.json'), json({ version: 1, port }), { flag: 'wx' });
    await writeFile(join(home, 'native-host.json'), json({ name: NAME, description: 'Thunderbird CLI native host',
      path: launcher, type: 'stdio', allowed_extensions: [EXTENSION_ID] }), { flag: 'wx' });
  } catch (error) {
    if (created) await rm(home, { recursive: true, force: true }).catch(() => {});
    if (error.code === 'SETUP_FAILED') throw error;
    throw fault('SETUP_FAILED', 'Setup requires a new credential directory with an existing writable parent');
  } finally {
    process.umask(umask);
  }
}

export async function registerLinux(home) {
  const manifest = join(home, 'native-host.json');
  const launcher = join(home, 'native-host.sh');
  const uid = process.getuid();
  for (const [path, directory] of [[home, true], [manifest, false], [launcher, false]]) {
    const stat = await lstat(path).catch(() => null);
    if (!stat || !(directory ? stat.isDirectory() : stat.isFile()) || stat.uid !== uid || (stat.mode & 0o077)) {
      throw fault('REGISTER_FAILED', 'Expected private user-owned Linux setup files; run setup first');
    }
  }
  let valid = false;
  try {
    const value = JSON.parse(await readBounded(manifest, 4096));
    valid = value.name === NAME && value.type === 'stdio' && value.path === launcher &&
      Array.isArray(value.allowed_extensions) && value.allowed_extensions.length === 1 && value.allowed_extensions[0] === EXTENSION_ID;
    await access(launcher, constants.X_OK);
  } catch { valid = false; }
  if (!valid) throw fault('REGISTER_FAILED', 'Native manifest or launcher is invalid');

  const mozilla = join(homedir(), '.mozilla');
  const directory = join(mozilla, 'native-messaging-hosts');
  const path = join(directory, `${NAME}.json`);
  const xdg = process.env.XDG_CONFIG_HOME;
  const preferred = join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config'), 'mozilla', 'native-messaging-hosts', `${NAME}.json`);
  const target = candidate => readlink(candidate).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw fault('REGISTER_FAILED', `Refusing to replace or shadow the existing registration at ${candidate}`);
  });
  const existingPreferred = await target(preferred);
  if (existingPreferred !== null && existingPreferred !== manifest) {
    throw fault('REGISTER_FAILED', `Refusing to shadow the existing registration at ${preferred}`);
  }
  for (const dir of [mozilla, directory]) {
    await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022)) {
      throw fault('REGISTER_FAILED', `Expected a user-owned directory not writable by others: ${dir}`);
    }
  }
  try {
    await symlink(manifest, path);
  } catch (error) {
    if (error.code !== 'EEXIST' || await target(path) !== manifest) {
      throw fault('REGISTER_FAILED', `Refusing to replace or unable to create the registration at ${path}`);
    }
  }
  return path;
}
