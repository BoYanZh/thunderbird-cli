// Debian native smoke test: Node 22+, Thunderbird 140+, and the stable XPI.
// Run as an unprivileged user. Use `xvfb-run -a` if a display is needed;
// without DISPLAY, the driver starts Thunderbird in its native headless mode.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = process.env.TB_TEST_CLI ?? fileURLToPath(new URL('../cli/main.mjs', import.meta.url));
assert.ok(isAbsolute(cli), 'TB_TEST_CLI must be an absolute path to the CLI JavaScript entrypoint');
const run = promisify(execFile);
const host = '127.0.0.1';
const addonId = 'tb@local.invalid';
const email = 'sender@example.invalid';
const incomingSubject = 'Debian smoke: unread fixture';
const incomingBody = 'Synthetic local message, never downloaded.';
const reqId = 'debian-smoke-draft-001';

async function freePort() {
  const server = createServer().listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitFor(label, check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

// Marionette is only used to arrange local test data, install the test XPI,
// and cleanly quit. The native transport, mailbox operations and restart
// assertions all go through the same CLI, host discovery and add-on as users.
function marionette(socket) {
  const stream = socket[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0), id = 0;
  async function read() {
    for (;;) {
      const colon = buffer.indexOf(58);
      if (colon !== -1) {
        const length = Number(buffer.subarray(0, colon).toString());
        assert.ok(Number.isSafeInteger(length) && length > 0 && length < 1024 * 1024, 'Invalid Marionette frame');
        const end = colon + 1 + length;
        if (buffer.length >= end) {
          const value = JSON.parse(buffer.subarray(colon + 1, end));
          buffer = buffer.subarray(end);
          return value;
        }
      } else assert.ok(buffer.length < 10, 'Invalid Marionette frame header');
      const { done, value } = await stream.next();
      assert.ok(!done, 'Marionette closed unexpectedly');
      buffer = Buffer.concat([buffer, value]);
    }
  }
  async function call(method, params = {}) {
    const serial = ++id;
    const payload = JSON.stringify([0, serial, method, params]);
    socket.write(`${Buffer.byteLength(payload)}:${payload}`);
    const [kind, received, err, result] = await read();
    assert.equal(kind, 1);
    assert.equal(received, serial);
    if (err) throw new Error(`${method}: ${err.message}\n${err.stacktrace ?? ''}`);
    return result;
  }
  return { read, call };
}

function only(items, predicate, label) {
  const matches = items.filter(predicate);
  assert.equal(matches.length, 1, `Expected exactly one ${label}: ${JSON.stringify(items)}`);
  return matches[0];
}

async function smoke(root, xpi) {
  const home = join(root, 'home'), profile = join(root, 'profile'), bridge = join(home, 'bridge');
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: root, LANG: 'C.UTF-8', GTK_USE_PORTAL: '0' };
  for (const name of ['config', 'cache', 'data', 'runtime']) {
    env[`XDG_${name.toUpperCase()}${name === 'runtime' ? '_DIR' : '_HOME'}`] = join(home, name);
  }
  if (process.env.DISPLAY) {
    env.DISPLAY = process.env.DISPLAY;
    if (process.env.XAUTHORITY) env.XAUTHORITY = process.env.XAUTHORITY;
  }
  await Promise.all([profile, ...Object.entries(env).filter(([key]) => key.startsWith('XDG_')).map(([, value]) => value)]
    .map(path => mkdir(path, { mode: 0o700, recursive: true })));

  async function tbRaw(command, ...args) {
    let stdout, code = 0;
    try { ({ stdout } = await run(process.execPath, [cli, command, '--home', bridge, ...args], { env, timeout: 40000 })); }
    catch (error) {
      if (!Number.isInteger(error.code) || !error.stdout) throw error;
      stdout = error.stdout; code = error.code;
    }
    const result = JSON.parse(stdout);
    assert.equal(code === 0, result.ok, `Inconsistent CLI exit code for ${command}`);
    return result;
  }
  async function tb(command, ...args) {
    const result = await tbRaw(command, ...args);
    assert.equal(result.ok, true, `tb ${command}: ${JSON.stringify(result)}`);
    return result.data;
  }
  async function reject(command, code, ...args) {
    const result = await tbRaw(command, ...args);
    assert.equal(result.ok, false, `tb ${command} must reject: ${JSON.stringify(result)}`);
    assert.equal(result.code, code, `tb ${command}: ${JSON.stringify(result)}`);
  }

  let instance, socket, rpc, log = '';
  const bridgePort = await freePort();
  let marionettePort;
  do { marionettePort = await freePort(); } while (marionettePort === bridgePort);
  await writeFile(join(profile, 'user.js'), [
    ['marionette.port', marionettePort], ['app.update.enabled', false],
    ['extensions.update.enabled', false], ['mail.shell.checkDefaultClient', false],
    ['mail.provider.enabled', false], ['browser.aboutwelcome.enabled', false],
    ['mailnews.start_page.enabled', false], ['network.manage-offline-status', false],
    ['offline.startup_state', 2], ['datareporting.policy.dataSubmissionEnabled', false]
  ].map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join('\n') + '\n', { mode: 0o600 });

  async function start() {
    log = '';
    let failure;
    const args = ['--no-remote', '--profile', profile, '--offline', '--marionette', '--remote-allow-system-access'];
    if (!env.DISPLAY) args.unshift('--headless');
    const child = spawn('thunderbird', args, { env, cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    instance = { child, closed };
    child.once('error', error => { failure = error; });
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { log = (log + text).slice(-8000); });
    socket = await waitFor('Thunderbird Marionette', async () => {
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Thunderbird exited during startup');
      const connection = createConnection({ host, port: marionettePort });
      try { await once(connection, 'connect'); return connection; }
      catch (error) { connection.destroy(); if (error.code === 'ECONNREFUSED') return false; throw error; }
    }, 45000);
    socket.setTimeout(35000, () => socket.destroy(new Error('Marionette socket timed out')));
    rpc = marionette(socket);
    assert.equal((await rpc.read()).marionetteProtocol, 3);
    const { capabilities } = await rpc.call('WebDriver:NewSession', { capabilities: { alwaysMatch: {} } });
    assert.equal(capabilities.browserName, 'thunderbird');
    assert.equal(capabilities['moz:profile'], profile, 'Refusing to automate a non-test profile');
    assert.ok(parseInt(capabilities.browserVersion, 10) >= 140, `Thunderbird 140+ required, found ${capabilities.browserVersion}`);
    await rpc.call('Marionette:SetContext', { value: 'chrome' });
    console.log(`Thunderbird ${capabilities.browserVersion} (${env.DISPLAY ? 'X11' : 'headless'})`);
  }
  async function chrome(fn, ...args) {
    return (await rpc.call('WebDriver:ExecuteScript', {
      script: `if (Services.dirsvc.get('ProfD', Ci.nsIFile).path !== arguments[0] || !Services.io.offline) {
        throw new Error('Refusing to run fixture code outside the offline test profile');
      } return (${fn})(...Array.from(arguments).slice(1));`, args: [profile, ...args]
    })).value;
  }
  async function stop() {
    await rpc.call('Marionette:Quit', { flags: ['eForceQuit'] });
    socket.destroy(); socket = undefined;
    const { code, signal } = await Promise.race([instance.closed, delay(15000, null, { ref: false }).then(() => { throw new Error('Thunderbird did not exit'); })]);
    assert.equal(code, 0, `Thunderbird did not quit cleanly (${signal})`);
    instance = undefined;
  }
  async function status() {
    const result = await waitFor('native CLI connection', async () => {
      const response = await tbRaw('status');
      if (response.ok) return response.data.connected && response.data;
      assert.ok(['CONNECTION_FAILED', 'DISCONNECTED'].includes(response.code), JSON.stringify(response));
      return false;
    });
    assert.equal(result.edition, 'read-draft', 'The smoke test requires the stable, non-sending XPI');
    assert.equal(result.requiresApproval, false);
  }

  try {
    console.log('Provisioning disposable Linux native host');
    await tb('setup', '--port', String(bridgePort));
    await tb('register-host');
    await start();
    const { pop, local } = await chrome((address, subject, body) => {
      const { MailServices } = ChromeUtils.importESModule('resource:///modules/MailServices.sys.mjs');
      const manager = MailServices.accounts;
      let local;
      try { local = manager.localFoldersServer; } catch { /* No Local Folders in the new profile yet. */ }
      if (!local) { manager.createLocalMailAccount(); local = manager.localFoldersServer; }
      const pop = manager.createAccount();
      const server = manager.createIncomingServer('debian-smoke', 'localhost', 'pop3');
      pop.incomingServer = server;
      manager.defaultAccount = pop;
      server.prettyName = 'Debian smoke POP';
      const identity = manager.createIdentity();
      identity.email = address;
      pop.addIdentity(identity);
      for (const root of [server.rootFolder, local.rootFolder]) {
        if (!root.containsChildNamed('Drafts')) root.createSubfolder('Drafts', null);
        root.getChildNamed('Drafts').setFlag(Ci.nsMsgFolderFlags.Drafts);
      }
      server.rootFolder.createSubfolder('Smoke Inbox', null);
      const inbox = server.rootFolder.getChildNamed('Smoke Inbox').QueryInterface(Ci.nsIMsgLocalMailFolder);
      inbox.addMessage([
        'From - Mon Jan 01 00:00:00 2024', 'X-Mozilla-Status: 0000', 'X-Mozilla-Status2: 00000000',
        'Message-ID: <incoming@smoke.invalid>', 'From: fixture@example.invalid', `To: ${address}`,
        'Date: Mon, 01 Jan 2024 00:00:00 +0000', `Subject: ${subject}`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '', body, ''
      ].join('\r\n'));
      Services.prefs.savePrefFile(null);
      return { pop: pop.key, local: manager.accounts.find(account => account.incomingServer.key === local.key).key };
    }, email, incomingSubject, incomingBody);
    assert.notEqual(pop, local);

    const installed = await chrome(async (path, id) => {
      const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
      const file = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
      file.initWithPath(path);
      const install = await AddonManager.getInstallForFile(file);
      if (install.error || install.addon?.id !== id) throw new Error(`Unexpected add-on: ${install.error}`);
      await install.install();
      const addon = await AddonManager.getAddonByID(id);
      return addon?.isActive && !addon.temporarilyInstalled;
    }, xpi, addonId);
    assert.equal(installed, true, 'Expected a persistent installation of the stable XPI');
    await status();
    assert.deepEqual(await tb('accounts'), [], 'New profile must have no grants');
    await reject('folders', 'FORBIDDEN', '--account', pop);

    // Seed the synthetic permission grants, not the ledger. This smoke tests
    // the native CLI and Thunderbird mail API integration, not Options UI.
    await chrome(async (id, popId, localId) => {
      const { ExtensionParent } = ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs');
      const ext = ExtensionParent.GlobalManager.getExtension(id);
      const background = [...ext.views].find(view => view.isBackgroundContext);
      const storage = await background.apiCan.asyncFindAPIPath('storage.local.callMethodInParentProcess');
      await storage('set', [{ draftPolicy: { [popId]: { read: true, draft: true }, [localId]: { read: true } } }]);
    }, addonId, pop, local);

    console.log('Checking unread read, Drafts import, and destination rejection');
    const accounts = await tb('accounts');
    assert.deepEqual(accounts.map(account => account.id).sort(), [pop, local].sort());
    const identity = only(accounts.find(account => account.id === pop).identities, item => item.email === email, 'POP identity');
    const popFolders = await tb('folders', '--account', pop);
    const inbox = only(popFolders, item => item.name === 'Smoke Inbox', 'POP Smoke Inbox');
    const draftFolder = item => item.specialUse.length === 1 && item.specialUse[0] === 'drafts';
    const drafts = only(popFolders, draftFolder, 'POP Drafts');
    const foreign = only(await tb('folders', '--account', local), draftFolder, 'Local Folders Drafts');
    const list = async (folder, unread = false) => (await tb('list', '--account', folder.accountId, '--folder', folder.id,
      '--unread', String(unread), '--limit', '20')).messages;
    const read = message => tb('read', '--message', String(message.id));
    const [message] = await list(inbox, true);
    assert.equal(message?.subject, incomingSubject);
    assert.equal(message.read, false);
    const readback = await read(message);
    assert.equal(readback.body.trimEnd(), incomingBody);
    assert.equal(readback.read, false);
    assert.deepEqual(await list(inbox, true), [message], 'Reading must not mark the message read');

    const draft = { accountId: pop, identityId: identity.id, to: ['recipient@example.invalid'], cc: [], bcc: [],
      subject: 'Debian smoke draft – 日本語', body: 'Synthetic draft\nGrüße from the offline profile.' };
    const file = join(root, 'draft.json');
    await writeFile(file, JSON.stringify(draft), { mode: 0o600 });
    const draftArgs = (folder, request = reqId) => ['--file', file, '--folder', folder.id, '--request-id', request];
    await reject('draft', 'FORBIDDEN', ...draftArgs(inbox, 'debian-smoke-wrong-folder'));
    await reject('draft', 'FORBIDDEN', ...draftArgs(foreign, 'debian-smoke-wrong-account'));
    assert.deepEqual(await list(inbox), [message]);
    assert.deepEqual(await list(foreign), []);
    assert.deepEqual(await list(drafts), []);
    const saved = await tb('draft', ...draftArgs(drafts));
    assert.equal(saved.requestId, reqId);
    assert.equal(saved.state, 'drafted');
    assert.match(saved.digest, /^[a-f0-9]{64}$/);
    async function assertDraft() {
      const contents = await list(drafts);
      assert.equal(contents.length, 1, 'Expected one draft, without duplicates');
      const copy = await read(contents[0]);
      assert.equal(copy.subject, draft.subject);
      assert.equal(copy.body.replace(/\r\n/g, '\n').trimEnd(), draft.body);
    }
    await assertDraft();

    console.log('Checking graceful restart, persisted grant and request replay');
    await stop();
    await start();
    await status();
    assert.deepEqual(await tb('accounts'), accounts);
    assert.deepEqual(await tb('request-status', '--request-id', reqId), saved);
    await assertDraft();
    assert.deepEqual(await tb('draft', ...draftArgs(drafts)), saved);
    await assertDraft();
    await reject('draft', 'CONFLICT', ...draftArgs(inbox));
    assert.equal((await list(inbox, true)).length, 1);
    await stop();
    console.log('Debian native Thunderbird smoke passed');
  } catch (error) {
    if (log) console.error(`Thunderbird output (tail):\n${log.trimEnd()}`);
    throw error;
  } finally {
    socket?.destroy();
    if (instance?.child.pid) {
      try { process.kill(-instance.child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
      await instance.closed;
    }
  }
}

assert.equal(process.platform, 'linux', 'This smoke driver is for native Linux Thunderbird');
assert.equal(process.argv.length, 3, 'Usage: node test/debian-smoke.mjs dist/thunderbird-cli.xpi');
const xpi = await realpath(process.argv[2]);
const root = await mkdtemp(join(await realpath(tmpdir()), 'thunderbird-cli-smoke-'));
try { await smoke(root, xpi); }
finally { await rm(root, { recursive: true, force: true }); }
