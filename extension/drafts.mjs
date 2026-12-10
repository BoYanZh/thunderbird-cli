import { fault, object, text, outgoingMessage, requestId, digest, bareMailbox } from './schema.mjs';

// Lower than the RFC 2047 limit (75 chars per encoded word), including for Unicode.
function encodedHeader(value) {
  if (!value) return '';
  const encoder = new TextEncoder(), words = [];
  let chunk = '', size = 0;
  for (const char of value) {
    const length = encoder.encode(char).length;
    if (size + length > 42) { words.push(chunk); chunk = ''; size = 0; }
    chunk += char; size += length;
  }
  words.push(chunk);
  return words.map(word => `=?UTF-8?B?${base64(word)}?=`).join('\r\n ');
}

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function draftFile(message, from) {
  const headers = [
    `From: ${from}`,
    ...['to', 'cc', 'bcc'].filter(key => message[key].length).map(key =>
      `${key[0].toUpperCase()}${key.slice(1)}: ${message[key].join(',\r\n ')}`),
    `Subject: ${encodedHeader(message.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@thunderbird-cli.invalid>`,
    `X-Identity-Key: ${message.identityId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64'
  ];
  const body = base64(message.body.replace(/\n/g, '\r\n')).match(/.{1,76}/g)?.join('\r\n') ?? '';
  return new File([headers.join('\r\n'), '\r\n\r\n', body, '\r\n'], 'draft.eml', { type: 'message/rfc822' });
}

export function drafts(api, allowed) {
  const storageKey = 'draftLedger';
  const view = r => ({ requestId: r.requestId, state: r.state === 'executing' ? 'uncertain' : r.state, digest: r.digest });
  async function ledger() {
    const records = (await api.storage.local.get(storageKey))[storageKey] ?? {};
    if (!records || typeof records !== 'object' || Array.isArray(records)) throw fault('STORAGE_FAILED');
    return records;
  }
  async function sender(message) {
    const account = (await api.accounts.list(false)).find(a => a.id === message.accountId);
    const from = account?.identities.find(i => i.id === message.identityId)?.email;
    if (!bareMailbox(from) || !/^[A-Za-z0-9_.-]+$/.test(message.identityId)) throw fault('INVALID_IDENTITY');
    return from;
  }
  async function destination(accountId, folderId) {
    try {
      const folder = await api.folders.get(folderId, false);
      if (folder.id === folderId && folder.accountId === accountId && !folder.isVirtual && !folder.isRoot &&
          folder.specialUse?.includes('drafts') && !folder.specialUse.some(use => use !== 'drafts') &&
          (await api.folders.getFolderCapabilities(folderId))?.canAddMessages === true) return folder;
    } catch { /* Do not disclose if an inaccessible folder exists. */ }
    throw fault('FORBIDDEN');
  }
  async function submit(params) {
    object(params, ['requestId', 'message', 'folderId']);
    const id = requestId(params.requestId), message = outgoingMessage(params.message), folderId = text(params.folderId, 512);
    const { accountId } = message;
    await allowed(accountId, 'draft');
    const from = await sender(message);
    const hash = await digest({ operation: 'draft', message, folderId, from });
    const records = await ledger();
    if (Object.hasOwn(records, id)) {
      if (records[id].digest !== hash) throw fault('CONFLICT');
      await allowed(accountId, 'draft');
      return view(records[id]);
    }
    if (Object.keys(records).length >= 1000) throw fault('OUTBOX_FULL');
    await destination(accountId, folderId);
    const file = draftFile(message, from);
    await allowed(accountId, 'draft');
    const record = { requestId: id, accountId, digest: hash, state: 'executing' };
    records[id] = record;
    await api.storage.local.set({ [storageKey]: records });
    let attempted = false;
    try {
      if (await sender(message) !== from) throw fault('CONFLICT');
      const target = await destination(accountId, folderId);
      await allowed(accountId, 'draft');
      attempted = true;
      const saved = await api.messages.import(file, target, { read: true });
      if (!saved?.id || saved.folder?.id !== folderId || saved.folder?.accountId !== accountId) throw fault('OUTCOME_UNKNOWN');
      record.state = 'drafted';
      await api.storage.local.set({ [storageKey]: records });
    } catch {
      record.state = attempted ? 'uncertain' : 'blocked';
      try { await api.storage.local.set({ [storageKey]: records }); } catch { /* Persisted executing is non-replayable. */ }
    }
    return view(record);
  }
  async function status(params) {
    object(params, ['requestId']);
    const records = await ledger(), id = requestId(params.requestId);
    if (!Object.hasOwn(records, id)) throw fault('NOT_FOUND');
    const r = records[id];
    await allowed(r.accountId, 'draft');
    return view(r);
  }
  return { submit, status };
}
