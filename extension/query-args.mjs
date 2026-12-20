import { fault, integer, object, text } from './schema.mjs';

export const queryFlags = {
  '--account': 'accountId', '--folder': 'folderId', '--recursive': 'recursive',
  '--limit': 'limit', '--unread': 'unread', '--read': 'read', '--starred': 'starred',
  '--since': 'since', '--before': 'before', '--query': 'query', '--subject': 'subject',
  '--from': 'from', '--to': 'to', '--message-id': 'headerMessageId', '--body': 'body', '--order': 'order'
};
export const queryBooleans = new Set(['read', 'unread', 'recursive', 'starred']);
const textFields = ['query', 'subject', 'from', 'to', 'headerMessageId', 'body'];

function parseDate(value) {
  const dateOnly = typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value);
  if (!dateOnly && (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value))) throw fault('INVALID_ARGS');
  const day = Date.parse(value.slice(0, 10));
  const stamp = Date.parse(value);
  if (!Number.isFinite(stamp) || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10) || value.slice(11, 13) === '24') throw fault('INVALID_ARGS');
  return stamp;
}

export function queryArgs(params, operation) {
  object(params, Object.values(queryFlags));
  text(params.accountId, 128);
  if (params.folderId !== undefined || operation === 'list') text(params.folderId, 512);
  for (const key of queryBooleans) if (params[key] !== undefined && typeof params[key] !== 'boolean') throw fault('INVALID_ARGS');
  for (const key of textFields) if (params[key] !== undefined && !text(params[key], 512).trim()) throw fault('INVALID_ARGS');
  const since = params.since === undefined ? null : parseDate(params.since);
  const before = params.before === undefined ? null : parseDate(params.before);
  if (since !== null && before !== null && since >= before) throw fault('INVALID_ARGS');
  if (params.unread === true && params.read !== undefined) throw fault('INVALID_ARGS');
  const order = params.order === undefined ? 'database' : params.order;
  if (!['database', 'newest', 'oldest'].includes(order)) throw fault('INVALID_ARGS');
  if (params.recursive !== undefined && !params.folderId) throw fault('INVALID_ARGS');
  if (order !== 'database' && (!params.folderId || params.recursive)) throw fault('SORT_UNSUPPORTED');
  const limit = integer(params.limit === undefined ? 25 : params.limit, 1, 100);
  return { ...params, order, since, before, limit };
}

export function cursorArg(params) {
  object(params, ['cursor']);
  if (typeof params.cursor !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.[1-9]\d{0,14}$/.test(params.cursor)) throw fault('INVALID_ARGS');
  return params.cursor;
}
