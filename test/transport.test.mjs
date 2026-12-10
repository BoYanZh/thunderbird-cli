import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, host, runCli } from './support.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer, request } from 'node:https';
import { outgoing } from './thunderbird-adapter.mjs';

test('configured CLI reaches the native extension peer over authenticated local TLS', { timeout: 30000 }, async t => {
  const { home } = await fixture(t);
  await host(t, home);
  const result = await runCli(home, 'status');
  assert.equal(result.status, 0);
  assert.deepEqual(result.data, { ok: true, data: { status: 'synthetic-ready' } });
});

test('CLI maps read and write commands strictly and sends only one request after a lost reply', { timeout: 30000 }, async t => {
  const { home } = await fixture(t);
  const file = join(home, 'synthetic-message.json'); await writeFile(file, JSON.stringify(outgoing));
  const requests = [];
  const peer = await host(t, home, req => {
    requests.push(req);
    if (req.operation === 'send') { peer.stdin.end(); return; }
    return { id: req.id, ok: true, data: { operation: req.operation, params: req.params } };
  });
  assert.deepEqual((await runCli(home, 'read', '--message', '7')).data.data, { operation: 'read', params: { messageId: 7 } });
  assert.deepEqual((await runCli(home, 'list', '--account', 'a', '--folder', 'inbox-a', '--unread', 'true', '--limit', '10')).data.data,
    { operation: 'list', params: { accountId: 'a', folderId: 'inbox-a', unread: true, limit: 10 } });
  assert.deepEqual((await runCli(home, 'draft', '--file', file, '--folder', 'drafts-a', '--request-id', 'cli-draft-001')).data.data,
    { operation: 'draft', params: { requestId: 'cli-draft-001', message: outgoing, folderId: 'drafts-a' } });
  assert.equal((await runCli(home, 'send', '--file', file, '--request-id', 'cli-send-001', '--confirm', 'true')).status, 2);
  const result = await runCli(home, 'send', '--file', file, '--request-id', 'cli-send-001');
  assert.equal(result.status, 1);
  assert.match(result.data.error, /status before retrying/);
  assert.equal(requests.filter(r => r.operation === 'send').length, 1);
  assert.deepEqual(requests.at(-1).params, { requestId: 'cli-send-001', message: outgoing });
});

test('mTLS and Origin checks reject unauthenticated peers before forwarding any mail request', { timeout: 30000 }, async t => {
  const config = await fixture(t);
  const foreign = await fixture(t);
  let forwarded = 0;
  await host(t, config.home, req => { forwarded++; return { id: req.id, ok: true, data: {} }; });
  const ca = await config.cert('ca.pem');
  const post = (tls, origin) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ operation: 'accounts', params: {} });
    const req = request({ ...tls, ca, host: '127.0.0.1', port: config.port, path: '/rpc', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...(origin ? { Origin: origin } : {}) } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end(body);
  });
  await assert.rejects(post({}));
  await assert.rejects(post({ cert: await foreign.cert('client.pem'), key: await foreign.cert('client-key.pem') }));
  await assert.rejects(post({ cert: await config.cert('server.pem'), key: await config.cert('server-key.pem') }));
  assert.equal(await post({ cert: await config.cert('client.pem'), key: await config.cert('client-key.pem') }, 'https://example.invalid'), 403);
  assert.equal(forwarded, 0);
});

test('CLI rejects a loopback listener presenting a different private CA', { timeout: 30000 }, async t => {
  const config = await fixture(t);
  const foreign = await fixture(t);
  let httpRequests = 0;
  const server = createServer({ cert: await foreign.cert('server.pem'), key: await foreign.cert('server-key.pem') }, (_, res) => {
    httpRequests++; res.end('{"ok":true}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject); server.listen(config.port, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await runCli(config.home, 'status');
  assert.equal(result.status, 1);
  assert.equal(result.data.code, 'CONNECTION_FAILED');
  assert.equal(httpRequests, 0);
});
