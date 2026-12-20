import { isDeepStrictEqual } from 'node:util';
import { call } from './client.mjs';
import { fault } from '../host/common.mjs';
import { cursorArg } from '../extension/query-args.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
function checkPage(page, params, cursor, scope) {
  const invalid = () => fault('INVALID_RESPONSE', 'Invalid retrieval page; check tb status for a compatible add-on');
  if (!Array.isArray(page?.messages) || page.messages.length > (params.limit ?? 25) ||
      ![page.examined, page.bodyUnavailable, page.bodyTruncated].every(count) ||
      page.scope?.source !== 'thunderbird-local' || page.scope.accountId !== params.accountId ||
      page.scope.folderId !== (params.folderId ?? null) || page.order !== (params.order ?? 'database') ||
      (scope !== null && !isDeepStrictEqual(page.scope, scope)) || page.truncated !== (page.nextCursor !== null)) throw invalid();
  if (page.nextCursor !== null) {
    try { cursorArg({ cursor: page.nextCursor }); } catch { throw invalid(); }
    if (cursor === page.nextCursor) throw invalid();
  }
}

// Write one bounded page at a time, awaiting stdout before requesting another.
export async function allPages(home, operation, params) {
  const totals = { pages: 0, examined: 0, matched: 0, bodyUnavailable: 0, bodyTruncated: 0, scope: null, order: null };
  let cursor = null;
  try {
    do {
      const reply = cursor === null ? await call(home, operation, params) : await call(home, 'next', { cursor });
      if (!reply.ok) throw fault(reply.code ?? 'QUERY_FAILED', reply.error ?? 'Query failed');
      const page = reply.data;
      checkPage(page, params, cursor, totals.scope);
      cursor = page.nextCursor;
      const line = JSON.stringify({ type: 'page', page: totals.pages + 1, messages: page.messages });
      await new Promise((resolve, reject) => process.stdout.write(line + '\n', err => err ? reject(err) : resolve()));
      totals.pages++;
      totals.examined += page.examined;
      totals.matched += page.messages.length;
      totals.bodyUnavailable += page.bodyUnavailable;
      totals.bodyTruncated += page.bodyTruncated;
      totals.scope = page.scope;
      totals.order = page.order;
    } while (cursor !== null);
    return { type: 'summary', ok: true, complete: true, ...totals };
  } catch (error) {
    if (cursor !== null) await call(home, 'close', { cursor }).catch(() => {}); // Best effort; preserve the original error.
    return { type: 'summary', ok: false, complete: false, code: error.code ?? 'FAILED',
      error: error.code ? error.message : 'Operation failed', ...totals };
  }
}
