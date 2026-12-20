export const fault = code => Object.assign(new Error(code), { code });
export const success = data => ({ ok: true, data });
export const failure = code => ({ ok: false, code, error: code });
export function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) throw fault('INVALID_ARGS');
  return value;
}
export function text(value, max, empty = false) {
  if (typeof value !== 'string' || (!empty && !value.length) || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw fault('INVALID_ARGS');
  return value;
}
export function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw fault('INVALID_ARGS');
  return value;
}
export function accountPolicy(value, { allowSend = true } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 30) throw fault('INVALID_ARGS');
  const output = Object.create(null);
  for (const [id, caps] of Object.entries(value)) {
    text(id, 128); object(caps, allowSend ? ['read', 'draft', 'send'] : ['read', 'draft']);
    if (Object.values(caps).some(v => typeof v !== 'boolean')) throw fault('INVALID_ARGS');
    output[id] = { read: caps.read === true, draft: caps.draft === true, ...(allowSend ? { send: caps.send === true } : {}) };
  }
  return output;
}
export function bareMailbox(value) {
  return typeof value === 'string' && value.length <= 254 &&
    /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(value) && !/[\r\n]/.test(value);
}
export function outgoingMessage(value) {
  object(value, ['accountId', 'identityId', 'to', 'cc', 'bcc', 'subject', 'body']);
  const line = (v, max, empty = false) => {
    text(v, max, empty);
    if (/[\r\n\t‪-‮⁦-⁩]/u.test(v)) throw fault('INVALID_ARGS');
    return v;
  };
  const addresses = values => {
    if (!Array.isArray(values) || values.length > 20) throw fault('INVALID_ARGS');
    return values.map(v => {
      line(v, 254);
      // Deliberately limited to bare ASCII mailboxes; no groups, display names or header syntax.
      if (!bareMailbox(v)) throw fault('INVALID_ARGS');
      return v;
    });
  };
  const result = { accountId: line(value.accountId, 128), identityId: line(value.identityId, 128),
    to: addresses(value.to), cc: addresses(value.cc ?? []), bcc: addresses(value.bcc ?? []),
    subject: line(value.subject, 500, true), body: text(value.body, 16000, true).replace(/\r\n?/g, '\n') };
  const count = result.to.length + result.cc.length + result.bcc.length;
  if (count < 1 || count > 20) throw fault('INVALID_ARGS');
  return result;
}
export function requestId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,95}$/.test(value)) throw fault('INVALID_ARGS');
  return value;
}
export async function digest(value) {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
export function header(msg) {
  return { id: msg.id, accountId: msg.folder?.accountId, folderId: msg.folder?.id,
    date: msg.date, subject: String(msg.subject || '').slice(0, 1000), author: String(msg.author || '').slice(0, 1000),
    read: msg.read === true, starred: msg.flagged === true,
    headerMessageId: typeof msg.headerMessageId === 'string' && msg.headerMessageId.length <= 512 ? msg.headerMessageId : null };
}
export function bodyText(tree, max) {
  let result = '', truncated = false, htmlOnly = false, visited = 0;
  function walk(part, depth) {
    if (++visited > 300 || depth > 20) { truncated = true; return; }
    if (part.name || /attachment/i.test(part.headers?.['content-disposition']?.[0] || '')) return;
    if (part.contentType === 'text/html') htmlOnly = true;
    if (part.contentType === 'text/plain' && typeof part.body === 'string') {
      const remaining = max - result.length;
      result += part.body.slice(0, Math.max(0, remaining));
      if (part.body.length > remaining) truncated = true;
    }
    for (const child of part.parts || []) { if (visited >= 300) { truncated = true; break; } walk(child, depth + 1); }
  }
  walk(tree, 0);
  return { body: result, truncated, htmlOnly: !result && htmlOnly };
}
