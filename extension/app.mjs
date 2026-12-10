import { fault, failure, success, object, text, integer, accountPolicy, header, bodyText } from './schema.mjs';

export async function startExtension(api, { readOnly = false, draftOnly = false } = {}) {
  const experimental = !readOnly && !draftOnly;
  const policyKey = readOnly ? 'readOnlyPolicy' : draftOnly ? 'draftPolicy' : 'policy';
  const parsePolicy = value => {
    if (!readOnly) return accountPolicy(value, { allowSend: experimental });
    object(value, Object.keys(value ?? {}));
    const entries = Object.entries(value);
    if (entries.length > 256) throw fault('INVALID_ARGS');
    const result = Object.create(null);
    for (const [id, caps] of entries) {
      text(id, 128); object(caps, ['read']);
      if (typeof caps.read !== 'boolean') throw fault('INVALID_ARGS');
      result[id] = { read: caps.read };
    }
    return result;
  };
  let port = null, ready = false, queue = Promise.resolve(), waiting = 0;
  const run = action => {
    if (waiting >= 8) return Promise.resolve(failure('BUSY'));
    waiting++;
    const task = queue.then(action).then(success, error => failure(error.code || 'FAILED'));
    queue = task.then(() => { waiting--; });
    return task;
  };
  async function policy() {
    try { return parsePolicy((await api.storage.local.get(policyKey))[policyKey] ?? {}); }
    catch { throw fault('FORBIDDEN'); }
  }
  async function allowed(accountId, capability) {
    if ((await policy())[accountId]?.[capability] !== true) throw fault('FORBIDDEN');
  }
  async function readableMessage(id) {
    let message;
    try { message = await api.messages.get(id); }
    catch { throw fault('FORBIDDEN'); }
    if (!message?.folder?.accountId || !message.folder.id) throw fault('FORBIDDEN');
    await allowed(message.folder.accountId, 'read');
    return message;
  }
  async function visibleAccounts() {
    const accounts = await api.accounts.list(false), p = await policy();
    return accounts.filter(a => Object.hasOwn(p, a.id) && Object.values(p[a.id]).some(Boolean));
  }
  const mail = experimental ? (await import('./outbox.mjs')).outbox(api, allowed) :
    draftOnly ? (await import('./drafts.mjs')).drafts(api, allowed) : null;
  async function dispatch({ operation, params = {} }) {
    if (mail && (operation === 'draft' || experimental && operation === 'send')) return mail.submit(params, operation);
    if (mail && operation === 'request-status') return mail.status(params);
    if (operation === 'status') {
      object(params, []);
      return { connected: ready, edition: readOnly ? 'read-only' : draftOnly ? 'read-draft' : 'experimental',
        requiresApproval: experimental, ...(readOnly ? { readOnly: true } : {}) };
    }
    if (operation === 'accounts') {
      object(params, []);
      return (await visibleAccounts()).map(a => ({ id: a.id, name: a.name, identities: a.identities.map(i => ({ id: i.id, email: i.email })) }));
    }
    if (operation === 'folders') {
      object(params, ['accountId']); text(params.accountId, 128); await allowed(params.accountId, 'read');
      const account = (await api.accounts.list(true)).find(a => a.id === params.accountId);
      if (!account) throw fault('NOT_FOUND');
      const folders = [];
      function walk(items, depth = 0) {
        if (depth > 20) throw fault('TOO_LARGE');
        for (const folder of items || []) {
          if (folders.length >= 500) throw fault('TOO_LARGE');
          folders.push({ id: folder.id, name: folder.name, accountId: account.id, specialUse: folder.specialUse ?? [] });
          walk(folder.subFolders, depth + 1);
        }
      }
      walk(account.rootFolder?.subFolders ?? account.folders); await allowed(params.accountId, 'read'); return folders;
    }
    if (operation === 'list') {
      object(params, ['accountId', 'folderId', 'unread', 'limit']); text(params.accountId, 128); text(params.folderId, 512);
      const limit = integer(params.limit ?? 25, 1, 100);
      if (params.unread !== undefined && typeof params.unread !== 'boolean') throw fault('INVALID_ARGS');
      await allowed(params.accountId, 'read');
      const folder = await api.folders.get(params.folderId, false);
      if (folder.accountId !== params.accountId) throw fault('FORBIDDEN');
      const messages = []; let page, pages = 0, truncated = false;
      try {
        page = await api.messages.query({ folderId: folder.id, ...(params.unread ? { unread: true } : {}) });
        for (;;) {
          await allowed(params.accountId, 'read');
          for (const m of page.messages) {
            if (m.folder?.accountId !== params.accountId || (params.unread && m.read)) continue;
            if (messages.length === limit) { truncated = true; break; }
            messages.push(header(m));
          }
          if (!page.id || messages.length >= limit || ++pages >= 50) { truncated ||= !!page.id; break; }
          page = await api.messages.continueList(page.id);
        }
      } finally { if (page?.id) { try { await api.messages.abortList(page.id); } catch { /* Already exhausted. */ } } }
      await allowed(params.accountId, 'read');
      return { messages, truncated, order: 'database' };
    }
    if (operation === 'read') {
      object(params, ['messageId', 'maxBody']); integer(params.messageId, 1, Number.MAX_SAFE_INTEGER);
      const max = integer(params.maxBody ?? 16000, 1, 64000);
      const msg = await readableMessage(params.messageId);
      // No messages.update, UI message opening or automatic decryption. This may still download/cache MIME.
      const full = await api.messages.getFull(params.messageId, { decrypt: false });
      const current = await readableMessage(params.messageId);
      if (current.folder.accountId !== msg.folder.accountId || current.folder.id !== msg.folder.id) throw fault('FORBIDDEN');
      return { ...header(current), ...bodyText(full, max) };
    }
    throw fault('FORBIDDEN');
  }
  api.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== api.runtime.id || sender.frameId > 0) return Promise.resolve(failure('FORBIDDEN'));
    if (experimental && sender.url === api.runtime.getURL('review/review.html')) return run(() => mail.review(message));
    if (sender.url === api.runtime.getURL('options/options.html')) {
      return (async () => {
        if (message.type === 'configure') {
          object(message, ['type', 'policy']);
          const p = parsePolicy(message.policy);
          const ids = new Set((await api.accounts.list(false)).map(a => a.id));
          if (Object.keys(p).some(id => !ids.has(id))) throw fault('INVALID_ARGS');
          await api.storage.local.set({ [policyKey]: p }); return success({ saved: true });
        }
        if (message.type === 'configuration') {
          object(message, ['type']);
          return success({ accounts: await api.accounts.list(false), policy: await policy(), connected: ready });
        }
        if (message.type === 'connect') { object(message, ['type']); connect(); return success({ connecting: !ready }); }
        throw fault('FORBIDDEN');
      })().catch(error => failure(error.code || 'FAILED'));
    }
    return Promise.resolve(failure('FORBIDDEN'));
  });
  function connect() {
    if (port) return;
    try {
      const current = api.runtime.connectNative('org.thunderbird_cli.host');
      port = current;
      current.onDisconnect.addListener(() => { if (port === current) { port = null; ready = false; } });
      current.onMessage.addListener(async request => {
        if (port !== current) return;
        if (request?.event === 'ready') { ready = true; return; }
        if (!request || typeof request.id !== 'string') return;
        const value = await run(() => {
          if (port !== current) throw fault('DISCONNECTED');
          object(request, ['id', 'operation', 'params']); text(request.id, 128); return dispatch(request);
        });
        try { current.postMessage({ id: request.id, ...value }); } catch { /* Never replay after disconnect. */ }
      });
    } catch { port = null; }
  }
  connect();
}
