#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { call } from './client.mjs';
import { fault, readBounded } from '../host/common.mjs';
import { outgoingMessage, requestId } from '../extension/schema.mjs';

const commands = {
  help: [], setup: ['--port'], 'register-host': [], status: [], accounts: [], folders: ['--account'],
  list: ['--account', '--folder', '--unread', '--limit'], read: ['--message', '--max-body'],
  draft: ['--file', '--folder', '--request-id'], send: ['--file', '--request-id'], 'request-status': ['--request-id']
};

try {
  const [command, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(commands, command)) throw fault('USAGE', 'Unknown command');
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--home', ...commands[command]].includes(args[i]) || !args[i + 1] || options[args[i]] !== undefined) throw fault('USAGE', 'Invalid options');
    options[args[i]] = args[i + 1];
  }
  const platform = process.platform;
  const defaultHome = platform === 'linux' ? join(homedir(), '.thunderbird-cli') : join(process.env.LOCALAPPDATA || homedir(), 'thunderbird-cli');
  const home = resolve(options['--home'] || process.env.TB_HOME || defaultHome);
  let result;
  if (command === 'setup') {
    const port = options['--port'] || '17700';
    if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw fault('USAGE', 'Invalid port');
    const host = fileURLToPath(new URL('../host/main.mjs', import.meta.url));
    if (platform === 'linux') {
      const { setupLinux } = await import('./setup-linux.mjs');
      await setupLinux(home, Number(port), host);
    } else if (platform === 'win32') {
      const script = fileURLToPath(new URL('../scripts/setup.ps1', import.meta.url));
      const setup = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, '-HomePath', home, '-Port', port, '-NodePath', process.execPath, '-HostPath', host], { encoding: 'utf8', timeout: 30000 });
      if (setup.status !== 0) throw fault('SETUP_FAILED', 'Setup failed; requires a new directory, supported paths, and PowerShell 7');
    } else throw fault('UNSUPPORTED', 'Setup supports Windows and Linux');
    result = { ok: true, data: { home, registered: false, installed: false } };
  } else if (command === 'register-host') {
    if (platform !== 'linux') throw fault('UNSUPPORTED', 'On Windows, use scripts/register-host.ps1');
    const { registerLinux } = await import('./setup-linux.mjs');
    const manifest = await registerLinux(home);
    result = { ok: true, data: { home, registered: true, manifest } };
  } else if (command === 'help') {
    result = { ok: true, data: { commands, note: 'All output is JSON. For a stable draft, pass --folder with a Drafts folder ID from the same account. send is experimental only and queues human review; it never approves. Use stable --request-id and query request-status before retrying. See README.md.' } };
  } else {
    const required = key => { if (!options[key]) throw fault('USAGE', `Missing ${key}`); return options[key]; };
    const number = (key, max) => {
      const s = required(key), n = Number(s);
      if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1 || n > max) throw fault('USAGE', `Invalid ${key}`);
      return n;
    };
    const params = {};
    if (['folders', 'list'].includes(command)) params.accountId = required('--account');
    if (command === 'list') {
      params.folderId = required('--folder');
      if (options['--unread'] !== undefined) {
        if (!['true', 'false'].includes(options['--unread'])) throw fault('USAGE', 'Invalid --unread');
        params.unread = options['--unread'] === 'true';
      }
      if (options['--limit']) params.limit = number('--limit', 100);
    }
    if (command === 'read') {
      params.messageId = number('--message', Number.MAX_SAFE_INTEGER);
      if (options['--max-body']) params.maxBody = number('--max-body', 64000);
    }
    if (['send', 'draft', 'request-status'].includes(command)) {
      try { params.requestId = requestId(required('--request-id')); }
      catch { throw fault('USAGE', 'Invalid or missing --request-id'); }
    }
    if (command === 'draft' && options['--folder']) params.folderId = options['--folder'];
    if (['send', 'draft'].includes(command)) {
      const file = required('--file');
      try { params.message = outgoingMessage(JSON.parse(await readBounded(resolve(file), 256 * 1024))); }
      catch { throw fault('USAGE', 'Invalid message file (plain text only, no attachments)'); }
    }
    result = await call(home, command, params);
  }
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.code ? error.message : 'Operation failed', code: error.code || 'FAILED' }));
  process.exitCode = error.code === 'USAGE' ? 2 : 1;
}
