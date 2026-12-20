import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startExtension } from '../extension/app.mjs';
import { thunderbird, policy, outgoing } from './thunderbird-adapter.mjs';

test('bounded unread listing returns headers without marking mail read or reading bodies', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  await tb.ui({ type: 'configure', policy }, tb.api.runtime.getURL('options/options.html'));
  tb.api.messages.getFull = async () => { throw new Error('Listing must not fetch bodies'); };
  const result = await tb.request('list', { accountId: 'a', folderId: 'inbox-a', unread: true, limit: 10 });
  assert.deepEqual(result.data.messages.map(m => [m.id, m.read]), [[7, false]]);
  assert.equal(result.data.order, 'database');
  assert.equal((await tb.request('list', { accountId: 'b', folderId: 'inbox-a' })).code, 'FORBIDDEN');
});

test('list can traverse more than 100 headers without skipping a Thunderbird page remainder', async () => {
  const tb = thunderbird(); await startExtension(tb.api, { draftOnly: true });
  const options = tb.api.runtime.getURL('options/options.html');
  await tb.ui({ type: 'configure', policy: { a: { read: true } } }, options);
  const make = (start, count) => Array.from({ length: count }, (_, i) => ({
    id: start + i, date: new Date('2024-01-01'), subject: `Fixture ${start + i}`,
    read: false, folder: { id: 'inbox-a', accountId: 'a' }
  }));
  const headers = [...make(1, 100), ...make(101, 35)];
  let more = 0;
  tb.api.messages.get = async id => headers[id - 1];
  tb.api.messages.query = async () => 'native';
  tb.api.messages.continueList = async () => {
    more++;
    return more === 1 ? { id: 'native', messages: headers.slice(0, 100) } : { id: null, messages: headers.slice(100) };
  };
  tb.api.messages.getFull = async () => assert.fail('Header listing must not open a body');
  const first = (await tb.request('list', { accountId: 'a', folderId: 'inbox-a', limit: 60 })).data;
  assert.equal(first.messages.length, 60);
  assert.equal(typeof first.nextCursor, 'string');
  const second = (await tb.request('next', { cursor: first.nextCursor })).data;
  assert.deepEqual(second.messages.map(m => m.id), make(61, 60).map(m => m.id));
  assert.deepEqual((await tb.request('next', { cursor: first.nextCursor })).data, second);
  const last = (await tb.request('next', { cursor: second.nextCursor })).data;
  assert.deepEqual(last.messages.map(m => m.id), make(121, 15).map(m => m.id));
  assert.equal(last.nextCursor, null);
  assert.equal(last.truncated, false);
  assert.equal(more, 2);
});

test('a scan-budget page can be empty without hiding matches on later pages', async () => {
  const tb = thunderbird(); await startExtension(tb.api, { readOnly: true });
  await tb.ui({ type: 'configure', policy: { a: { read: true } } }, tb.api.runtime.getURL('options/options.html'));
  const matching = { ...await tb.api.messages.get(7), subject: 'Matching receipt' };
  let pages = 0;
  tb.api.messages.query = async () => 'scan';
  tb.api.messages.continueList = async () => ++pages <= 5
    ? { id: 'scan', messages: Array.from({ length: 100 }, () => ({ ...matching, subject: 'Other' })) }
    : { id: null, messages: [matching] };
  const first = (await tb.request('search', { accountId: 'a', folderId: 'inbox-a', subject: 'RECEIPT' })).data;
  assert.deepEqual(first.messages, []);
  assert.equal(typeof first.nextCursor, 'string');
  const next = (await tb.request('next', { cursor: first.nextCursor })).data;
  assert.deepEqual(next.messages.map(m => m.id), [7]);
  assert.equal(next.nextCursor, null);
});

for (const [action, description] of [['closed', 'closed'], ['revoked', 'revoked'], ['expired', 'expired'], ['moved', 'stale after a message moves']]) {
  test(`a cursor that is ${description} does not replay cached headers`, async t => {
    const tb = thunderbird(); await startExtension(tb.api, { draftOnly: true });
    const options = tb.api.runtime.getURL('options/options.html');
    await tb.ui({ type: 'configure', policy: { a: { read: true } } }, options);
    const base = await tb.api.messages.get(7);
    const headers = [7, 8, 9].map(id => ({ ...base, id }));
    let aborted = false, nativePage = 0;
    tb.api.messages.get = async id => headers.find(h => h.id === id);
    tb.api.messages.query = async () => 'native';
    tb.api.messages.continueList = async () => ({ id: aborted ? null : 'native', messages: aborted ? [] : headers.slice(nativePage, ++nativePage) });
    tb.api.messages.abortList = async () => { aborted = true; };
    const first = (await tb.request('list', { accountId: 'a', folderId: 'inbox-a', limit: 1 })).data;
    assert.equal((await tb.request('next', { cursor: first.nextCursor })).data.messages[0].id, 8);
    const params = { cursor: first.nextCursor };
    if (action === 'closed') assert.deepEqual((await tb.request('close', params)).data, { closed: true });
    if (action === 'revoked') await tb.ui({ type: 'configure', policy: {} }, options);
    if (action === 'expired') {
      const future = Date.now() + 120001;
      t.mock.method(Date, 'now', () => future);
    }
    if (action === 'moved') headers[1].folder = { id: 'inbox-b', accountId: 'b' };
    const result = await tb.request('next', params);
    assert.equal(result.code, action === 'moved' ? 'QUERY_CHANGED' : 'CURSOR_EXPIRED');
    assert.equal(result.data, undefined);
    assert.equal(aborted, true);
  });
}

test('body search checks current scope, avoids decryption and reports incomplete coverage', async () => {
  const tb = thunderbird(); await startExtension(tb.api, { readOnly: true });
  await tb.ui({ type: 'configure', policy: { a: { read: true } } }, tb.api.runtime.getURL('options/options.html'));
  const base = await tb.api.messages.get(7);
  const headers = [
    { ...base, id: 1, size: 600 },
    { ...base, id: 2, size: 2 * 1024 * 1024 + 1 },
    { ...base, id: 3, size: 500, headersOnly: true },
    { ...base, id: 4, size: 800, folder: { id: 'inbox-b', accountId: 'b' } },
    { ...base, id: 5, size: 900 },
    { ...base, id: 6, size: 70000 }
  ];
  tb.api.messages.query = async () => 'native';
  tb.api.messages.continueList = async () => ({ id: null, messages: headers });
  tb.api.messages.get = async id => headers.find(h => h.id === id);
  const bodies = [];
  tb.api.messages.getFull = async (id, options) => {
    assert.deepEqual(options, { decrypt: false });
    bodies.push(id);
    if (id === 1) return { parts: [{ contentType: 'text/plain', body: 'Invoice total' }] };
    if (id === 5) return { parts: [{ contentType: 'text/html', body: 'Invoice total' }] };
    return { parts: [{ contentType: 'text/plain', body: 'x'.repeat(64000) + 'Invoice total' }] };
  };
  const { data } = await tb.request('search', { accountId: 'a', folderId: 'inbox-a', body: 'INVOICE' });
  assert.deepEqual(bodies, [1, 5, 6]);
  assert.deepEqual(data.messages.map(m => [m.id, m.read]), [[1, false]]);
  assert.equal(data.bodyUnavailable, 3);
  assert.equal(data.bodyTruncated, 1);
  assert.equal(data.nextCursor, null);
});

test('virtual folders are not queried, and date sort is gated by Thunderbird version', async () => {
  const tb = thunderbird(); await startExtension(tb.api, { draftOnly: true });
  await tb.ui({ type: 'configure', policy: { a: { read: true } } }, tb.api.runtime.getURL('options/options.html'));
  const get = tb.api.accounts.get;
  tb.api.accounts.get = async id => {
    const account = await get(id);
    account.folders.push({ id: 'virtual-a', accountId: 'a', isVirtual: true });
    return account;
  };
  const queries = [], query = tb.api.messages.query;
  tb.api.messages.query = async args => { queries.push(args.folderId); return query(args); };
  assert.equal((await tb.request('search', { accountId: 'a', folderId: 'virtual-a' })).code, 'FORBIDDEN');
  assert.equal((await tb.request('search', { accountId: 'a', folderId: 'other' })).code, 'FORBIDDEN');
  const result = (await tb.request('search', { accountId: 'a' })).data;
  assert.deepEqual(queries, ['inbox-a']);
  assert.equal(result.scope.skippedVirtualFolders, 1);
  assert.equal(result.scope.folderCount, 1);
  tb.api.runtime.getBrowserInfo = async () => ({ version: '140.0' });
  assert.equal((await tb.request('status')).data.capabilities.dateSort, false);
  assert.equal((await tb.request('search', { accountId: 'a', folderId: 'inbox-a', order: 'newest' })).code, 'SORT_UNSUPPORTED');
  assert.equal((await tb.request('search', { accountId: 'a', order: 'oldest' })).code, 'SORT_UNSUPPORTED');
});

test('read-only build persists multiple explicit account grants and never enables compose', async () => {
  const tb = thunderbird();
  delete tb.api.compose;
  delete tb.api.tabs;
  await tb.api.storage.local.set({ policy });
  await startExtension(tb.api, { readOnly: true });
  const options = tb.api.runtime.getURL('options/options.html');
  assert.deepEqual((await tb.request('accounts')).data, []);
  assert.equal((await tb.ui({ type: 'configure', policy }, options)).code, 'INVALID_ARGS');
  assert.equal((await tb.ui({ type: 'configure', policy: { a: { read: true }, b: { read: true } } }, options)).ok, true);
  await startExtension(tb.api, { readOnly: true });
  assert.deepEqual((await tb.request('accounts')).data.map(a => a.id), ['a', 'b']);
  assert.equal((await tb.request('folders', { accountId: 'b' })).ok, true);
  assert.equal((await tb.request('read', { messageId: 7 })).data.body, 'Synthetic body');
  for (const operation of ['draft', 'send', 'request-status']) {
    assert.equal((await tb.request(operation)).code, 'FORBIDDEN');
  }
});

test('fresh extension denies mailbox access and unsupported destructive operations', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  assert.equal((await tb.request('read', { messageId: 7 })).code, 'FORBIDDEN');
  assert.equal((await tb.request('delete', { messageId: 7 })).code, 'FORBIDDEN');
  assert.equal((await tb.request('accounts')).data.length, 0);
});

test('only the trusted options page can grant account access and reads preserve unread state', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  const options = tb.api.runtime.getURL('options/options.html');
  assert.equal((await tb.request('configure', { policy })).code, 'FORBIDDEN');
  assert.equal((await tb.ui({ type: 'configure', policy }, 'https://example.invalid/')).code, 'FORBIDDEN');
  assert.equal((await tb.ui({ type: 'configure', policy }, options)).ok, true);
  assert.deepEqual((await tb.request('accounts')).data.map(a => a.id), ['a']);
  const read = await tb.request('read', { messageId: 7, maxBody: 4096 });
  assert.equal(read.data.body, 'Synthetic body');
  assert.equal(read.data.read, false);
  assert.equal((await tb.request('folders', { accountId: 'b' })).code, 'FORBIDDEN');
  tb.api.storage.local.get = async () => { throw new Error('Storage unavailable'); };
  assert.equal((await tb.request('read', { messageId: 7 })).code, 'FORBIDDEN');
});

test('a missing message and a message outside the read grant return the same error', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  await tb.ui({ type: 'configure', policy: { b: { read: true } } }, tb.api.runtime.getURL('options/options.html'));
  let bodyLookups = 0;
  tb.api.messages.getFull = async () => { bodyLookups++; return {}; };
  const denied = await tb.request('read', { messageId: 7 });
  const missing = await tb.request('read', { messageId: 8 });
  assert.equal(denied.code, 'FORBIDDEN');
  assert.deepEqual({ ok: missing.ok, code: missing.code, error: missing.error }, { ok: denied.ok, code: denied.code, error: denied.error });
  assert.equal(bodyLookups, 0);
});

test('send requests require trusted review of immutable content and duplicate approval cannot resend', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  await tb.ui({ type: 'configure', policy }, tb.api.runtime.getURL('options/options.html'));
  const params = { requestId: 'outbound-001', message: outgoing };
  const queued = await tb.request('send', params);
  assert.equal(queued.data.state, 'pending');
  assert.equal(tb.delivered.length, 0);
  assert.equal((await tb.request('approve', { requestId: params.requestId })).code, 'FORBIDDEN');
  const pending = (await tb.ui({ type: 'pending' })).data;
  assert.equal(pending[0].message.body, outgoing.body);
  assert.equal((await tb.ui({ type: 'approve', requestId: params.requestId, digest: 'wrong' })).code, 'CONFLICT');
  const approval = { type: 'approve', requestId: params.requestId, digest: pending[0].digest };
  assert.equal((await tb.ui(approval)).data.state, 'sent');
  assert.equal((await tb.ui(approval)).data.state, 'sent');
  assert.equal((await tb.request('send', params)).data.state, 'sent');
  assert.equal(tb.delivered.length, 1);
  assert.equal(tb.delivered[0].plainTextBody, outgoing.body);
  const changed = { ...params, message: { ...outgoing, bcc: ['unexpected@example.invalid'] } };
  assert.equal((await tb.request('send', changed)).code, 'CONFLICT');
});

test('uncertain sends survive restart and cannot be approved or submitted again', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  await tb.ui({ type: 'configure', policy }, tb.api.runtime.getURL('options/options.html'));
  const params = { requestId: 'outbound-002', message: outgoing };
  const queued = await tb.request('send', params);
  const send = tb.api.compose.sendMessage;
  tb.api.compose.sendMessage = async id => { await send(id); throw new Error('Connection lost after acceptance'); };
  assert.equal((await tb.ui({ type: 'approve', requestId: params.requestId, digest: queued.data.digest })).data.state, 'uncertain');
  await startExtension(tb.api);
  assert.equal((await tb.request('request-status', { requestId: params.requestId })).data.state, 'uncertain');
  assert.equal((await tb.request('send', params)).data.state, 'uncertain');
  assert.equal((await tb.ui({ type: 'approve', requestId: params.requestId, digest: queued.data.digest })).data.state, 'uncertain');
  assert.equal(tb.delivered.length, 1);
});

test('stable drafts import only into an explicit Drafts folder in the granted sender account', async () => {
  const tb = thunderbird();
  delete tb.api.compose;
  delete tb.api.tabs;
  await startExtension(tb.api, { draftOnly: true });
  const options = tb.api.runtime.getURL('options/options.html');
  const config = p => tb.ui({ type: 'configure', policy: p }, options);
  assert.equal((await config({ a: { draft: true, send: true } })).code, 'INVALID_ARGS');
  assert.equal((await config({ a: { draft: true }, b: { draft: true } })).ok, true);
  const params = { requestId: 'stable-draft-001', message: outgoing };
  assert.equal((await tb.request('draft', params)).code, 'INVALID_ARGS');
  for (const folderId of ['drafts-b', 'virtual-a', 'inbox-a', 'missing']) {
    assert.equal((await tb.request('draft', { ...params, folderId })).code, 'FORBIDDEN');
  }
  assert.equal(tb.drafts.length, 0);
  assert.equal((await tb.request('send', params)).code, 'FORBIDDEN');
  assert.equal((await tb.ui({ type: 'pending' })).code, 'FORBIDDEN');
  const valid = { ...params, folderId: 'drafts-a' };
  assert.equal((await tb.request('draft', valid)).data.state, 'drafted');
  await startExtension(tb.api, { draftOnly: true });
  assert.equal((await tb.request('draft', valid)).data.state, 'drafted');
  assert.equal((await tb.request('request-status', { requestId: params.requestId })).data.state, 'drafted');
  assert.equal(tb.drafts.length, 1);
  assert.equal(tb.drafts[0].folder.id, 'drafts-a');
  assert.match(tb.drafts[0].text, /\r\nSubject: =\?UTF-8\?B\?U3ludGhldGljIG91dGJvdW5k\?=\r\n/);
});

test('draft permission saves one draft without sending and never grants send permission', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  await tb.ui({ type: 'configure', policy: { a: { draft: true } } }, tb.api.runtime.getURL('options/options.html'));
  const params = { requestId: 'draft-0001', message: outgoing };
  assert.equal((await tb.request('draft', params)).data.state, 'drafted');
  assert.equal((await tb.request('draft', params)).data.state, 'drafted');
  assert.equal((await tb.request('request-status', { requestId: params.requestId })).data.state, 'drafted');
  assert.equal(tb.drafts.length, 1);
  assert.equal(tb.delivered.length, 0);
  assert.equal((await tb.request('send', { ...params, requestId: 'outbound-003' })).code, 'FORBIDDEN');
});

test('a saved draft with a lost final ledger write remains uncertain and is not imported again', async () => {
  const tb = thunderbird(); await startExtension(tb.api, { draftOnly: true });
  const options = tb.api.runtime.getURL('options/options.html');
  await tb.ui({ type: 'configure', policy: { a: { draft: true } } }, options);
  const params = { requestId: 'stable-draft-uncertain', message: outgoing, folderId: 'drafts-a' };
  const save = tb.api.storage.local.set, importMessage = tb.api.messages.import;
  tb.api.messages.import = async (...args) => {
    const result = await importMessage(...args);
    tb.api.storage.local.set = async () => { throw new Error('Storage unavailable after import'); };
    return result;
  };
  assert.equal((await tb.request('draft', params)).data.state, 'uncertain');
  tb.api.storage.local.set = save;
  await startExtension(tb.api, { draftOnly: true });
  assert.equal((await tb.request('request-status', { requestId: params.requestId })).data.state, 'uncertain');
  assert.equal((await tb.request('draft', params)).data.state, 'uncertain');
  assert.equal((await tb.request('draft', { ...params, folderId: 'drafts-b' })).code, 'CONFLICT');
  assert.equal(tb.drafts.length, 1);
});

test('trusted rejection is durable and cannot later be approved', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  await tb.ui({ type: 'configure', policy }, tb.api.runtime.getURL('options/options.html'));
  const params = { requestId: 'rejected-001', message: outgoing };
  const queued = await tb.request('send', params);
  const decision = { requestId: params.requestId, digest: queued.data.digest };
  assert.equal((await tb.ui({ type: 'reject', ...decision })).data.state, 'rejected');
  assert.equal((await tb.ui({ type: 'approve', ...decision })).data.state, 'rejected');
  assert.equal((await tb.request('send', params)).data.state, 'rejected');
  assert.equal(tb.delivered.length, 0);
});

test('pre-send check cancels changes to approved recipients before any delivery', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  await tb.ui({ type: 'configure', policy }, tb.api.runtime.getURL('options/options.html'));
  const params = { requestId: 'mutated-001', message: outgoing };
  const queued = await tb.request('send', params);
  const send = tb.api.compose.sendMessage;
  tb.api.compose.sendMessage = async id => {
    tb.compositions.get(id).bcc.push('unexpected@example.invalid');
    return send(id);
  };
  const result = await tb.ui({ type: 'approve', requestId: params.requestId, digest: queued.data.digest });
  assert.equal(result.data.state, 'blocked');
  assert.equal(tb.delivered.length, 0);
});

test('revocation hides pending content and allows only rejecting the request', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  const options = tb.api.runtime.getURL('options/options.html');
  await tb.ui({ type: 'configure', policy }, options);
  const queued = await tb.request('send', { requestId: 'revoked-001', message: outgoing });
  await tb.ui({ type: 'configure', policy: {} }, options);
  const item = (await tb.ui({ type: 'pending' })).data[0];
  assert.equal(item.revoked, true);
  assert.equal(item.message, undefined);
  const decision = { requestId: 'revoked-001', digest: queued.data.digest };
  assert.equal((await tb.ui({ type: 'approve', ...decision })).code, 'FORBIDDEN');
  assert.equal((await tb.ui({ type: 'reject', ...decision })).data.state, 'rejected');
  assert.equal(tb.delivered.length, 0);
});

test('interrupted final persistence leaves a non-replayable pre-send record', async () => {
  const tb = thunderbird(); await startExtension(tb.api);
  await tb.ui({ type: 'configure', policy }, tb.api.runtime.getURL('options/options.html'));
  const params = { requestId: 'crashed-001', message: outgoing };
  const queued = await tb.request('send', params);
  const save = tb.api.storage.local.set, send = tb.api.compose.sendMessage;
  tb.api.storage.local.set = async () => { throw new Error('Storage unavailable'); };
  const approval = { type: 'approve', requestId: params.requestId, digest: queued.data.digest };
  assert.equal((await tb.ui(approval)).ok, false);
  assert.equal(tb.delivered.length, 0);
  tb.api.storage.local.set = save;
  tb.api.compose.sendMessage = async id => {
    const result = await send(id);
    tb.api.storage.local.set = async () => { throw new Error('Storage unavailable after send'); };
    return result;
  };
  assert.equal((await tb.ui(approval)).data.state, 'uncertain');
  tb.api.storage.local.set = save;
  await startExtension(tb.api);
  assert.equal((await tb.request('request-status', { requestId: params.requestId })).data.state, 'uncertain');
  assert.equal((await tb.ui(approval)).data.state, 'uncertain');
  assert.equal(tb.delivered.length, 1);
});
