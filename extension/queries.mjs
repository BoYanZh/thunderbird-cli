import { fault, header, bodyText } from './schema.mjs';
import { cursorArg, queryArgs } from './query-args.mjs';

const idle = 120_000, maxSessions = 6, maxWork = 500, pageTime = 1250;
const pageBytes = 640 * 1024; // Leave room in the native frame for the envelope and metadata.
const maxBodyMessageBytes = 2 * 1024 * 1024;
const encoder = new TextEncoder();
const physical = folder => !folder.isVirtual && !folder.isUnified && !folder.isTag && !folder.isRoot;
const lower = value => String(value ?? '').toLowerCase();
const bareId = value => String(value ?? '').replace(/^<(.+)>$/, '$1');

export function queries(api, allowed) {
  const sessions = new Map();
  let timer, generation = 0;

  async function dateSort() {
    const { version } = await api.runtime.getBrowserInfo();
    return Number.parseInt(version, 10) >= 148;
  }

  async function folderAt(accountId, folderId) {
    const folder = await api.folders.get(folderId, false).catch(() => null);
    return folder?.id === folderId && folder.accountId === accountId && physical(folder) ? folder : null;
  }

  async function scope(q) {
    if (q.folderId && !q.recursive) {
      if (!await folderAt(q.accountId, q.folderId)) throw fault('FORBIDDEN');
      return { ids: [q.folderId], skippedVirtualFolders: 0 };
    }
    const account = await api.accounts.get(q.accountId, true).catch(() => null);
    if (!account) throw fault('NOT_FOUND');
    const ids = [], seen = new Set();
    let found = !q.folderId, skippedVirtualFolders = 0;
    function walk(folders, selected, depth = 0) {
      if (depth > 50) throw fault('TOO_LARGE');
      for (const folder of folders ?? []) {
        if (folder.accountId !== q.accountId || seen.has(folder.id)) continue;
        seen.add(folder.id);
        if (seen.size > 5000) throw fault('TOO_LARGE');
        const target = folder.id === q.folderId;
        if (target && !physical(folder)) throw fault('FORBIDDEN');
        if (target) found = true;
        if ((selected || target) && !physical(folder) && !folder.isRoot) {
          skippedVirtualFolders++;
          continue;
        }
        if ((selected || target) && physical(folder)) ids.push(folder.id);
        walk(folder.subFolders, selected || target, depth + 1);
      }
    }
    walk(account.rootFolder?.subFolders ?? account.folders, found);
    if (!found) throw fault('FORBIDDEN');
    return { ids, skippedVirtualFolders };
  }

  // Thunderbird owns the native result list. Keep at most one open per search,
  // never expose its ID, and drain an aborted list to release native tracking.
  async function release(s) {
    try {
      if (s.pending && s.native) {
        try { await api.messages.abortList(s.native); } catch { /* In-flight continuation may already have exhausted it. */ }
      }
      await s.pending;
      if (!s.native) return;
      await api.messages.abortList(s.native);
      while (s.native) {
        const page = await api.messages.continueList(s.native);
        s.native = page.id;
      }
    } catch { /* The list may already have been discarded by Thunderbird. */ }
  }
  function discard(s) {
    if (s.closed) return;
    s.closed = true;
    s.cached = null;
    s.buffer = [];
    s.held = null;
    void release(s).finally(() => {
      sessions.delete(s.id);
      if (!sessions.size) { clearInterval(timer); timer = undefined; }
    });
  }
  function sweep() {
    for (const s of sessions.values()) if (!s.busy && s.expires <= Date.now()) discard(s);
  }
  function clear() {
    generation++;
    for (const s of sessions.values()) discard(s);
  }

  async function currentMessage(s, msg) {
    if (s.closed) throw fault('CURSOR_EXPIRED');
    const current = await api.messages.get(msg.id).catch(() => null);
    if (s.closed) throw fault('CURSOR_EXPIRED');
    if (current?.folder?.accountId !== s.q.accountId || current.folder.id !== msg.folderId) throw fault('QUERY_CHANGED');
    return current;
  }

  async function checkPage(s, response) {
    const folders = new Set(response.messages.map(msg => msg.folderId));
    for (const folderId of folders) {
      if (!await folderAt(s.q.accountId, folderId)) throw fault('QUERY_CHANGED');
    }
    // Reject a stale page rather than dropping rows and silently advancing past them.
    for (let i = 0; i < response.messages.length; i += 16) {
      await Promise.all(response.messages.slice(i, i + 16).map(msg => currentMessage(s, msg)));
    }
    await allowed(s.q.accountId, 'read');
    if (s.closed) throw fault('CURSOR_EXPIRED');
    return response;
  }

  function matches(q, msg) {
    const stamp = msg.date instanceof Date ? msg.date.getTime() : Date.parse(msg.date);
    if ((q.since !== null || q.before !== null) && (!Number.isFinite(stamp) ||
        (q.since !== null && stamp < q.since) || (q.before !== null && stamp >= q.before))) return false;
    if ((q.unread === true && msg.read !== false) ||
        (q.read !== undefined && msg.read !== q.read) || (q.starred !== undefined && msg.flagged !== q.starred)) return false;
    const subject = lower(msg.subject), author = lower(msg.author);
    const recipients = [...(msg.recipients ?? []), ...(msg.ccList ?? []), ...(msg.bccList ?? [])].map(lower);
    return (!q.query || subject.includes(q.query) || author.includes(q.query) || recipients.some(v => v.includes(q.query))) &&
      (!q.subject || subject.includes(q.subject)) && (!q.from || author.includes(q.from)) &&
      (!q.to || recipients.some(v => v.includes(q.to))) &&
      (!q.headerMessageId || bareId(msg.headerMessageId) === q.headerMessageId);
  }

  async function bodyMatch(s, msg) {
    const current = await currentMessage(s, { id: msg.id, folderId: msg.folder.id });
    if (current.headersOnly || !Number.isSafeInteger(current.size) || current.size < 0 || current.size > maxBodyMessageBytes) return { missing: true };
    await allowed(s.q.accountId, 'read');
    if (s.closed) throw fault('CURSOR_EXPIRED');
    try {
      // Same plain-text policy as read: no rendering or decryption.
      const content = bodyText(await api.messages.getFull(msg.id, { decrypt: false }), 64000);
      return { match: lower(content.body).includes(s.q.body), missing: !content.body,
        partial: content.truncated };
    } catch { return { missing: true }; }
  }

  async function fetchPage(s) {
    if (!s.native) {
      const q = s.q, folderId = s.ids[s.folder];
      if (!await folderAt(q.accountId, folderId)) throw fault('QUERY_CHANGED');
      await allowed(q.accountId, 'read');
      if (s.closed) throw fault('CURSOR_EXPIRED');
      if (q.order === 'database') {
        // Thunderbird prefilters at second precision. Use a superset and apply
        // exact inclusive/exclusive bounds to the returned header timestamps.
        s.native = await api.messages.query({ folderId, accountId: q.accountId, returnMessageListId: true,
          includeSubFolders: false, messagesPerPage: 100,
          ...(q.since === null ? {} : { fromDate: new Date(Math.floor(q.since / 1000) * 1000 - 1000) }),
          ...(q.before === null ? {} : { toDate: new Date(Math.ceil(q.before / 1000) * 1000) }) });
      } else {
        const page = await api.messages.list(folderId, { sortType: 'date', sortOrder: q.order === 'newest' ? 'descending' : 'ascending' });
        s.native = page.id;
        return page.messages;
      }
    }
    if (s.closed) return [];
    const page = await api.messages.continueList(s.native);
    if (!page) throw fault('QUERY_FAILED');
    s.native = page.id;
    return page.messages;
  }

  // Keep an in-flight read across short RPC slices so a slow folder or body
  // does not block the serialized extension queue until the host times out.
  async function step(s, work, deadline) {
    s.pending ??= Promise.resolve().then(work).then(value => ({ value }), error => ({ error }));
    let timeout;
    let result;
    try {
      result = await Promise.race([s.pending, new Promise(resolve => {
        timeout = setTimeout(resolve, Math.max(0, deadline - performance.now()));
      })]);
    } finally { clearTimeout(timeout); }
    if (!result) return null;
    s.pending = null;
    if (result.error) throw result.error;
    if (s.closed) throw fault('CURSOR_EXPIRED');
    return result;
  }

  async function page(s) {
    const messages = [], deadline = performance.now() + pageTime;
    let examined = 0, bodyUnavailable = 0, bodyTruncated = 0, bytes = 0;
    while (messages.length < s.q.limit && examined < maxWork && performance.now() < deadline) {
      if (s.closed) throw fault('CURSOR_EXPIRED');
      if (s.held) {
        const size = encoder.encode(JSON.stringify(s.held)).length + 1;
        if (bytes + size > pageBytes) break;
        bytes += size; messages.push(s.held); s.held = null;
        continue;
      }
      if (s.offset === s.buffer.length) {
        if (!s.pending && !s.native && s.started) {
          s.folder++; s.started = false;
        }
        if (s.folder >= s.ids.length) break;
        const result = await step(s, () => fetchPage(s), deadline);
        if (!result) break;
        s.buffer = result.value; s.offset = 0; s.started = true;
        continue;
      }
      const msg = s.buffer[s.offset];
      if (msg.folder?.accountId === s.q.accountId && msg.folder.id === s.ids[s.folder] && matches(s.q, msg)) {
        if (s.q.body) {
          const result = await step(s, () => bodyMatch(s, msg), deadline);
          if (!result) break;
          const { match, missing, partial } = result.value;
          bodyUnavailable += Number(!!missing); bodyTruncated += Number(!!partial);
          if (match) s.held = header(msg);
        } else {
          s.held = header(msg);
        }
      }
      s.offset++; examined++;
    }
    const more = !!(s.held || s.pending || s.native || s.offset < s.buffer.length ||
      s.folder + Number(s.started) < s.ids.length);
    await allowed(s.q.accountId, 'read');
    if (s.closed) throw fault('CURSOR_EXPIRED');
    return { messages, order: s.q.order, truncated: more, nextCursor: more ? `${s.id}.${s.sequence + 1}` : null,
      scope: { accountId: s.q.accountId, folderId: s.q.folderId ?? null, recursive: !s.q.folderId || !!s.q.recursive,
        folderCount: s.ids.length, skippedVirtualFolders: s.skippedVirtualFolders, source: 'thunderbird-local',
        bodySearch: s.q.body ? 'bounded-plain-text' : null }, examined, bodyUnavailable, bodyTruncated };
  }

  async function advance(s, sequence) {
    s.busy = true;
    try {
      await allowed(s.q.accountId, 'read');
      if (s.closed) throw fault('CURSOR_EXPIRED');
      if (sequence === s.sequence && s.cached) return await checkPage(s, s.cached);
      if (sequence !== s.sequence + 1 || s.cached?.nextCursor === null) throw fault('CURSOR_EXPIRED');
      s.sequence = sequence;
      s.cached = await checkPage(s, await page(s));
      if (!s.cached.nextCursor) s.buffer = [];
      return s.cached;
    } catch (error) {
      discard(s);
      throw ['FORBIDDEN', 'CURSOR_EXPIRED', 'QUERY_CHANGED'].includes(error.code) ? error : fault('QUERY_FAILED');
    } finally { s.busy = false; s.expires = Date.now() + idle; }
  }

  async function start(operation, args) {
    const q = queryArgs(args, operation);
    const g = generation;
    await allowed(q.accountId, 'read');
    if (q.order !== 'database' && !await dateSort()) throw fault('SORT_UNSUPPORTED');
    const resolved = await scope(q);
    if (g !== generation) throw fault('CURSOR_EXPIRED');
    sweep();
    if (sessions.size >= maxSessions) {
      // Completed first pages need no replay slot. If all slots are active,
      // make the caller close/exhaust an existing search rather than evict one.
      for (const s of sessions.values()) {
        if (s.cached?.nextCursor === null && !s.closed) {
          discard(s);
          if (!s.pending && !s.native) sessions.delete(s.id);
          if (sessions.size < maxSessions) break;
        }
      }
      if (sessions.size >= maxSessions) throw fault('CURSOR_LIMIT');
    }
    for (const key of ['query', 'subject', 'from', 'to', 'body']) if (q[key]) q[key] = lower(q[key]);
    if (q.headerMessageId) q.headerMessageId = bareId(q.headerMessageId);
    const s = { id: crypto.randomUUID(), q, ...resolved, folder: 0, native: null, buffer: [], offset: 0,
      sequence: -1, expires: Date.now() + idle };
    sessions.set(s.id, s);
    timer ??= setInterval(sweep, 5000);
    timer?.unref?.();
    const result = await advance(s, 0);
    if (!result.nextCursor) discard(s); // No continuation or replay token has been issued.
    return result;
  }

  async function continueSearch(operation, params) {
    const [id, raw] = cursorArg(params).split('.'), sequence = Number(raw);
    sweep();
    const s = sessions.get(id);
    if (!s || s.closed || s.expires <= Date.now() ||
        sequence !== s.sequence && (sequence !== s.sequence + 1 || !s.cached?.nextCursor)) throw fault('CURSOR_EXPIRED');
    if (operation === 'close') { discard(s); return { closed: true }; }
    return advance(s, sequence);
  }
  return { start, continueSearch, clear, dateSort };
}
