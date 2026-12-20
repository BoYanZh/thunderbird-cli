import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cli, fixture, host, runCli, runCliRaw } from './support.mjs';

const token = n => `9629d5a9-b256-442b-946e-241dcddc8092.${n}`;
const scope = { accountId: 'a', folderId: 'inbox-a', recursive: false, folderCount: 1,
  skippedVirtualFolders: 0, source: 'thunderbird-local', bodySearch: 'bounded-plain-text' };
const page = (messages, nextCursor, examined, bodyUnavailable = 0, bodyTruncated = 0) => ({
  messages, nextCursor, truncated: nextCursor !== null, order: 'database', scope, examined, bodyUnavailable, bodyTruncated
});
const records = stdout => stdout.trimEnd().split('\n').map(line => JSON.parse(line));

test('--all-pages streams matches past empty pages and totals local coverage once', async t => {
  const { home } = await fixture(t);
  const pages = [page([{ id: 1 }], token(1), 4, 1), page([], token(2), 8, 2, 1), page([{ id: 9 }], null, 3, 0, 1)];
  const calls = [];
  await host(t, home, ({ id, operation, params }) => {
    calls.push([operation, params]);
    return { id, ok: true, data: pages.shift() };
  });
  const { status, stdout } = await runCliRaw(home, 'search', '--account', 'a', '--all-pages', '--folder', 'inbox-a', '--body', 'word', '--limit', '1');
  assert.equal(status, 0, stdout);
  assert.deepEqual(records(stdout), [
    { type: 'page', page: 1, messages: [{ id: 1 }] }, { type: 'page', page: 2, messages: [] },
    { type: 'page', page: 3, messages: [{ id: 9 }] },
    { type: 'summary', ok: true, complete: true, pages: 3, examined: 15, matched: 2,
      bodyUnavailable: 3, bodyTruncated: 2, scope, order: 'database' }
  ]);
  assert.deepEqual(calls, [['search', { accountId: 'a', folderId: 'inbox-a', body: 'word', limit: 1 }],
    ['next', { cursor: token(1) }], ['next', { cursor: token(2) }]]);
});

test('--all-pages reports only accepted pages on an interrupted or incompatible scan', async t => {
  const { home } = await fixture(t);
  const first = page([{ id: 1 }], token(1), 7, 2, 1);
  let replies, calls;
  await host(t, home, ({ id, operation }) => {
    calls.push(operation);
    if (operation === 'close') return { id, ok: true, data: { closed: true } };
    return { id, ...(replies.shift() ?? { ok: false, code: 'UNEXPECTED', error: 'Unexpected extra request' }) };
  });
  for (const [next, code] of [
    [{ ok: false, code: 'CURSOR_EXPIRED', error: 'Cursor expired' }, 'CURSOR_EXPIRED'],
    [{ ok: true, data: { messages: [], truncated: false } }, 'INVALID_RESPONSE'],
    [{ ok: true, data: first }, 'INVALID_RESPONSE'],
    [{ ok: true, data: { ...page([], null, 3), bodyUnavailable: -1 } }, 'INVALID_RESPONSE']
  ]) {
    replies = [{ ok: true, data: first }, next]; calls = [];
    const { status, stdout } = await runCliRaw(home, 'list', '--all-pages', '--folder', 'inbox-a', '--account', 'a', '--body', 'word');
    assert.equal(status, 1);
    const [accepted, summary, ...extra] = records(stdout);
    assert.deepEqual(accepted, { type: 'page', page: 1, messages: [{ id: 1 }] });
    assert.equal(summary.code, code);
    assert.equal(typeof summary.error, 'string');
    assert.deepEqual({ ...summary, error: '' }, { type: 'summary', ok: false, code, error: '', complete: false,
      pages: 1, examined: 7, matched: 1, bodyUnavailable: 2, bodyTruncated: 1, scope, order: 'database' });
    assert.deepEqual(extra, []);
    assert.deepEqual(calls, ['list', 'next', 'close']);
  }
  replies = [{ ok: true, data: { messages: [], truncated: false } }]; calls = [];
  const legacy = await runCli(home, 'search', '--account', 'a', '--all-pages');
  assert.equal(legacy.status, 1);
  assert.equal(legacy.data.code, 'INVALID_RESPONSE');
  assert.equal(legacy.data.complete, false);
  assert.equal(legacy.data.pages, 0);
  assert.deepEqual(calls, ['search']);
});

test('--all-pages retains partial counts when transport disappears', async t => {
  const { home } = await fixture(t);
  const child = await host(t, home, ({ id, operation }) => {
    if (operation === 'next') { child.stdin.end(); return; }
    return { id, ok: true, data: page([], token(1), 4) };
  });
  const result = await runCliRaw(home, 'list', '--account', 'a', '--folder', 'inbox-a', '--body', 'word', '--all-pages');
  assert.equal(result.status, 1);
  const [empty, summary] = records(result.stdout);
  assert.deepEqual(empty.messages, []);
  assert.equal(summary.type, 'summary');
  assert.equal(summary.complete, false);
  assert.equal(summary.code, 'CONNECTION_FAILED');
  assert.equal(summary.pages, 1);
  assert.equal(summary.examined, 4);
  assert.equal(summary.matched, 0);
});

test('unknown commands fail with a structured usage error, without connecting', () => {
  const result = spawnSync(process.execPath, [cli, 'delete', '7'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: 'Unknown command', code: 'USAGE' });
});

test('retrieval commands send typed flags and unchanged date strings to a synthetic extension peer', { timeout: 30000 }, async t => {
  const { home } = await fixture(t);
  const cursor = '9629d5a9-b256-442b-946e-241dcddc8092.1';
  await host(t, home, ({ id, operation, params }) => ({ id, ok: true, data: { operation, params } }));
  const cases = [
    [['search', '--account', 'a'], { accountId: 'a' }],
    [['list', '--account', 'a', '--folder', 'inbox-a', '--recursive', 'false', '--read', 'false',
      '--unread', 'false', '--starred', 'true', '--limit', '100', '--since', '2025-01-01',
      '--before', '2025-02-01T14:30:00.123Z', '--query', 'Invoice', '--subject', 'April',
      '--from', 'sender@example.invalid', '--to', 'recipient@example.invalid',
      '--message-id', '<mail@example.invalid>', '--body', 'Payment received', '--order', 'oldest'],
    { accountId: 'a', folderId: 'inbox-a', recursive: false, read: false, unread: false, starred: true,
      limit: 100, since: '2025-01-01', before: '2025-02-01T14:30:00.123Z', query: 'Invoice',
      subject: 'April', from: 'sender@example.invalid', to: 'recipient@example.invalid',
      headerMessageId: '<mail@example.invalid>', body: 'Payment received', order: 'oldest' }],
    [['next', '--cursor', cursor], { cursor }],
    [['close', '--cursor', cursor], { cursor }]
  ];
  for (const [[operation, ...args], params] of cases) {
    const result = await runCli(home, operation, ...args);
    assert.equal(result.status, 0, JSON.stringify(result.data));
    assert.deepEqual(result.data, { ok: true, data: { operation, params } });
  }
});

test('invalid retrieval arguments fail locally before credential lookup', () => {
  const base = ['search', '--account', 'a'];
  const cases = [
    ['search'], ['list', '--account', 'a'], ['next'], ['close', '--cursor', 'bad-token'],
    [...base, '--all-pages', '--all-pages'], [...base, '--all-pages', 'true'],
    [...base, '--limit', '--all-pages'], ['accounts', '--all-pages'], ['next', '--all-pages'],
    [...base, '--recursive', 'true'], [...base, '--recursive', 'false'],
    [...base, '--folder', 'inbox-a', '--recursive', 'yes'],
    [...base, '--since', '2025-02-30'], [...base, '--before', '2025-04-01T12:00:00+01:00'],
    [...base, '--since', '2025-05-01', '--before', '2025-05-01T00:00:00Z'],
    [...base, '--limit', '0'], [...base, '--limit', '101'], [...base, '--limit', '1e1'],
    [...base, '--read', 'true', '--unread', 'true'], [...base, '--starred', 'True'],
    [...base, '--subject', '   '], [...base, '--query', 'a', '--query', 'b'],
    [...base, '--order', 'ascending'], ['read', '--message', '7', '--query', 'no']
  ];
  for (const args of cases) {
    const result = spawnSync(process.execPath, [cli, ...args, '--home', cli], { encoding: 'utf8' });
    assert.equal(result.status, 2, JSON.stringify({ args, output: result.stdout, stderr: result.stderr }));
    assert.equal(JSON.parse(result.stdout).code, 'USAGE');
  }
});

test('date sorting cannot be requested for account-wide or recursive scopes', () => {
  for (const scope of [[], ['--folder', 'inbox-a', '--recursive', 'true']]) {
    const result = spawnSync(process.execPath,
      [cli, 'search', '--account', 'a', ...scope, '--order', 'newest', '--home', cli], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).code, 'SORT_UNSUPPORTED');
  }
});

test('offline help explains scope, sorting capability, and when to stop paging', () => {
  const result = spawnSync(process.execPath, [cli, 'help', '--home', cli], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  const { ok, data } = JSON.parse(result.stdout);
  assert.equal(ok, true);
  assert.match(data.retrieval.options['--all-pages'], /JSON Lines.*summary.*complete/);
  assert.deepEqual(data.commands.next, ['--cursor']);
  assert.deepEqual(data.commands.close, ['--cursor']);
  assert.match(data.retrieval.usage.search, /--account ACCOUNT_ID \[--folder FOLDER_ID\]/);
  assert.match(data.retrieval.options['--order'], /148/);
  assert.match(data.retrieval.pagination, /nextCursor.*null/);
});
