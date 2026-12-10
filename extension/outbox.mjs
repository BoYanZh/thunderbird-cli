import { fault, object, outgoingMessage, requestId, digest } from './schema.mjs';

// Calls are serialized by the extension request queue. Never evict deduplication records.
export function outbox(api, allowed) {
  const managed = new Map();
  api.tabs.onRemoved.addListener(tabId => managed.delete(tabId));
  async function check(tabId, fields, r) {
    const m = r.message;
    const addressesMatch = key => Array.isArray(fields[key]) && fields[key].length === m[key].length && fields[key].every((v, i) => v === m[key][i]);
    const empty = v => Array.isArray(v) && v.length === 0;
    if (fields.identityId !== m.identityId || fields.from !== r.from || fields.isPlainText !== true ||
        fields.subject !== m.subject || fields.plainTextBody?.replace(/\r\n?/g, '\n') !== m.body ||
        !['to', 'cc', 'bcc'].every(addressesMatch) || !empty(fields.replyTo) || !empty(fields.newsgroups) ||
        !empty(fields.followupTo) || fields.attachVCard !== false || fields.attachPublicPGPKey !== false ||
        !empty(await api.compose.listAttachments(tabId)) || await identity(m) !== r.from) throw fault('COMPOSE_MISMATCH');
    await allowed(r.accountId, r.operation);
  }
  api.compose.onBeforeSend.addListener(async (tab, fields) => {
    const item = managed.get(tab.id);
    if (!item) return; // Ordinary manual composition is unaffected.
    if (!item.armed) return { cancel: true };
    item.armed = false;
    try { await check(tab.id, fields, item.record); item.checked = true; }
    catch { item.blocked = true; return { cancel: true }; }
  });
  async function records() {
    const value = (await api.storage.local.get('outbox')).outbox ?? {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('STORAGE_FAILED');
    return value;
  }
  const view = record => ({ requestId: record.requestId, state: record.state === 'executing' ? 'uncertain' : record.state, digest: record.digest });
  async function identity(message) {
    const account = (await api.accounts.list(false)).find(a => a.id === message.accountId);
    const value = account?.identities.find(i => i.id === message.identityId);
    if (!value?.email) throw fault('INVALID_IDENTITY');
    return value.email;
  }
  async function submit(params, operation = 'send') {
    object(params, ['requestId', 'message']); const id = requestId(params.requestId);
    const message = outgoingMessage(params.message);
    await allowed(message.accountId, operation);
    const from = await identity(message);
    const hash = await digest({ operation, message, from });
    const all = await records();
    if (Object.hasOwn(all, id)) {
      if (all[id].digest !== hash) throw fault('CONFLICT');
      await allowed(message.accountId, operation);
      return view(all[id]);
    }
    if (Object.keys(all).length >= 1000 || (operation === 'send' && Object.values(all).filter(r => r.state === 'pending').length >= 5)) throw fault('OUTBOX_FULL');
    const record = { requestId: id, digest: hash, operation, state: 'pending', accountId: message.accountId, from, message };
    await allowed(message.accountId, operation);
    all[id] = record;
    if (operation === 'draft') return execute(all, record);
    await api.storage.local.set({ outbox: all });
    return view(record);
  }
  async function review(message) {
    if (message.type === 'pending') {
      object(message, ['type']);
      const pending = [];
      for (const r of Object.values(await records())) {
        if (r.state !== 'pending' || r.operation !== 'send') continue;
        try { await allowed(r.accountId, 'send'); pending.push({ ...view(r), from: r.from, message: r.message }); }
        catch { pending.push({ ...view(r), revoked: true }); }
      }
      return pending;
    }
    object(message, ['type', 'requestId', 'digest']);
    if (!['approve', 'reject'].includes(message.type)) throw fault('FORBIDDEN');
    const all = await records(), r = all[requestId(message.requestId)];
    if (!r) throw fault('NOT_FOUND');
    if (r.operation !== 'send') throw fault('FORBIDDEN');
    if (message.type === 'approve') await allowed(r.accountId, 'send');
    if (message.digest !== r.digest) throw fault('CONFLICT');
    if (r.state !== 'pending') return view(r);
    if (message.type === 'reject') {
      r.state = 'rejected'; delete r.message; delete r.from;
      await api.storage.local.set({ outbox: all }); return view(r);
    }
    if (await identity(r.message) !== r.from) throw fault('CONFLICT');
    return execute(all, r);
  }
  async function execute(all, r) {
    r.state = 'executing';
    // Persist BEFORE any compose side effect. An interrupted attempt is never replayed.
    await api.storage.local.set({ outbox: all });
    let tab, attempted = false;
    const item = { record: r, armed: false, checked: false, blocked: false };
    try {
      await allowed(r.accountId, r.operation);
      const m = r.message;
      tab = await api.compose.beginNew({ identityId: m.identityId, from: r.from, to: m.to, cc: m.cc, bcc: m.bcc,
        replyTo: [], newsgroups: [], followupTo: [], attachVCard: false, attachPublicPGPKey: false,
        subject: m.subject, isPlainText: true, plainTextBody: m.body });
      managed.set(tab.id, item);
      await check(tab.id, await api.compose.getComposeDetails(tab.id), r);
      attempted = true;
      if (r.operation === 'send') {
        item.armed = true;
        const result = await api.compose.sendMessage(tab.id, { mode: 'sendNow' });
        if (!item.checked || result?.mode !== 'sendNow') throw fault('OUTCOME_UNKNOWN');
      } else await api.compose.saveMessage(tab.id, { mode: 'draft' });
      r.state = r.operation === 'send' ? 'sent' : 'drafted'; delete r.message; delete r.from;
      await api.storage.local.set({ outbox: all });
    } catch {
      r.state = !attempted || item.blocked ? 'blocked' : 'uncertain'; delete r.message; delete r.from;
      try { await api.storage.local.set({ outbox: all }); } catch { /* Persisted executing remains non-retryable. */ }
    } finally {
      item.armed = false;
      if (tab) { try { await api.tabs.remove(tab.id); } catch { /* Keep the disarmed guard if the window is still open. */ } }
    }
    return view(r);
  }
  async function status(params) {
    object(params, ['requestId']);
    const r = (await records())[requestId(params.requestId)];
    if (!r) throw fault('NOT_FOUND');
    await allowed(r.accountId, r.operation);
    return view(r);
  }
  return { submit, review, status };
}
