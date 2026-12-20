#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { call } from './client.mjs';
import { fault, readBounded } from '../host/common.mjs';
import { outgoingMessage, requestId } from '../extension/schema.mjs';
import { allPages } from './all-pages.mjs';
import { cursorArg, queryArgs, queryBooleans, queryFlags } from '../extension/query-args.mjs';

const retrievalOptions = [...Object.keys(queryFlags), '--all-pages'];
const commands = {
  help: [], setup: ['--port'], 'register-host': [], status: [], accounts: [], folders: ['--account'],
  list: retrievalOptions, search: retrievalOptions, next: ['--cursor'], close: ['--cursor'],
  read: ['--message', '--max-body'],
  draft: ['--file', '--folder', '--request-id'], send: ['--file', '--request-id'], 'request-status': ['--request-id']
};

try {
  const [command, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(commands, command)) throw fault('USAGE', 'Unknown command');
  const options = {};
  const allowed = ['--home', ...commands[command]];
  for (let i = 0; i < args.length;) {
    const flag = args[i++];
    if (!allowed.includes(flag) || Object.hasOwn(options, flag)) throw fault('USAGE', 'Invalid options');
    if (flag === '--all-pages') options[flag] = true;
    else {
      if (!args[i] || args[i] === '--all-pages') throw fault('USAGE', `Missing value for ${flag}`);
      options[flag] = args[i++];
    }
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
    result = { ok: true, data: { commands, retrieval: {
      usage: {
        list: 'tb list --account ACCOUNT_ID --folder FOLDER_ID [filters]',
        search: 'tb search --account ACCOUNT_ID [--folder FOLDER_ID] [filters]',
        next: 'tb next --cursor TOKEN', close: 'tb close --cursor TOKEN'
      },
      options: {
        '--all-pages': 'Bare flag on list/search. Stream JSON Lines: one page record per page, then a summary with complete, pages, examined, matched, bodyUnavailable, bodyTruncated, scope and order. Only exit 0 with complete:true means the local scan finished.',
        '--recursive': 'true or false; only with --folder. true includes subfolders.',
        '--limit': '1 to 100 matches per page (default 25); no total match cap.',
        '--since': 'Inclusive UTC date (YYYY-MM-DD) or timestamp (YYYY-MM-DDTHH:mm:ss[.sss]Z).',
        '--before': 'Exclusive UTC date or timestamp, in the same formats as --since.',
        '--query': 'Case-insensitive substring in subject, sender, or recipients.',
        '--subject / --from / --to': 'Case-insensitive substring in the specified header field.',
        '--message-id': 'Exact Message-ID header; surrounding angle brackets are optional. Not the numeric ID used by read.',
        '--body': 'Opt-in case-insensitive substring in up to 64,000 UTF-16 code units of non-attachment plain text, without HTML or decryption. May download/cache MIME; see bodyUnavailable and bodyTruncated.',
        '--read / --unread / --starred': 'Use true or false. --read false selects unread; --unread false does not filter. Do not combine --unread true with --read.',
        '--order': 'database (default), newest, or oldest. Date order requires a single nonrecursive folder and Thunderbird 148+; otherwise SORT_UNSUPPORTED.'
      },
      pagination: 'Continue until nextCursor is null, even after an empty page. Use close if stopping early. If a next response is lost, retry the same token to replay the latest continuation. Cursors expire after 120 seconds idle or on restart, native-host disconnect, or grant changes.',
      scope: 'Requires a Read grant. Searches Thunderbird’s local headers, not the provider’s mailbox. See tb status for capabilities.retrieval and capabilities.dateSort.'
    }, note: 'All output is JSON. For a stable draft, pass --folder with a Drafts folder ID from the same account. send is experimental only and queues human review; it never approves. Use stable --request-id and query request-status before retrying. See README.md.' } };
  } else {
    const required = key => { if (!options[key]) throw fault('USAGE', `Missing ${key}`); return options[key]; };
    const number = (key, max) => {
      const s = required(key), n = Number(s);
      if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1 || n > max) throw fault('USAGE', `Invalid ${key}`);
      return n;
    };
    const params = {};
    if (command === 'folders') params.accountId = required('--account');
    if (command === 'list' || command === 'search') {
      required('--account');
      if (command === 'list') required('--folder');
      for (const [flag, key] of Object.entries(queryFlags)) {
        const value = options[flag];
        if (value === undefined) continue;
        if (queryBooleans.has(key)) {
          if (value !== 'true' && value !== 'false') throw fault('USAGE', `Invalid ${flag}: expected true or false`);
          params[key] = value === 'true';
        } else {
          params[key] = key === 'limit' ? number(flag, 100) : value;
        }
      }
      // Use the shared validator, but keep the original date strings for RPC.
      try { queryArgs(params, command); }
      catch (error) {
        if (error.code !== 'INVALID_ARGS') throw error;
        throw fault('USAGE', `Invalid ${command} options; see tb help`);
      }
    }
    if (command === 'next' || command === 'close') {
      params.cursor = required('--cursor');
      try { cursorArg(params); }
      catch (error) {
        if (error.code !== 'INVALID_ARGS') throw error;
        throw fault('USAGE', 'Invalid --cursor: use the token returned by list, search, or next');
      }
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
    if (options['--all-pages']) {
      // A downstream reader can close the pipe. Do not crash on the stream's
      // error event or report success if even the final summary could not flush.
      process.stdout.on('error', () => { process.exitCode = 1; });
      result = await allPages(home, command, params);
    } else result = await call(home, command, params);
  }
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.code ? error.message : 'Operation failed', code: error.code || 'FAILED' }));
  process.exitCode = error.code === 'USAGE' ? 2 : 1;
}
