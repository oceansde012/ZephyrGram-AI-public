export class MemoryError extends Error {
  constructor(code, statusCode = 400) { super(code); this.code = code; this.statusCode = statusCode; }
}
const invalid = () => { throw new MemoryError('invalid_memory_input'); };
const bounded = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0');
export function principal(record) {
  // tgId originates in authenticated token storage, never in a request parameter.
  if (!record || !/^[1-9][0-9]{0,18}$/.test(record.tgId || '')) throw new MemoryError('telegram_owned_token_required', 403);
  return String(record.tgId);
}
export function accountPrincipal(record, headers = {}) {
  const ownerId = principal(record);
  const expected = headers['x-zephyr-account-id'];
  if (typeof expected !== 'string' || !/^[1-9][0-9]{0,18}$/.test(expected)) {
    throw new MemoryError('memory_account_required');
  }
  // The header only selects among accounts the verified token is bound to: its owner tg_id
  // or an explicit zg_token_accounts row. Memory stays keyed by the returned ID, never mixed.
  const linked = Array.isArray(record.accountIds) && record.accountIds.includes(expected);
  if (expected !== ownerId && !linked) throw new MemoryError('memory_account_mismatch', 403);
  return expected;
}
export function scope(ownerId, params) {
  if (!/^[1-9][0-9]{0,18}$/.test(ownerId)) invalid();
  const dialogId = String(params.dialogId || '');
  const topicId = String(params.topicId ?? '');
  if (!/^-?[1-9][0-9]{0,18}$/.test(dialogId) || !/^\d{1,10}$/.test(topicId)) invalid();
  if (BigInt(dialogId) < -(1n << 63n) || BigInt(dialogId) > (1n << 63n) - 1n || Number(topicId) > 2147483647) invalid();
  return { ownerId, dialogId, topicId: Number(topicId) };
}
export function onlyKeys(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object) || Object.keys(object).some(key => !keys.includes(key))) invalid();
}
export function retention(value = 30) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 90) invalid();
  return value;
}
export function messages(value, now = Date.now(), s = null) {
  if (!Array.isArray(value) || !value.length || value.length > 50) invalid();
  const seen = new Set();
  return value.map(row => {
    onlyKeys(row, ['messageId', 'senderId', 'speaker', 'text', 'date']);
    if (typeof row.senderId !== 'string' && !Number.isSafeInteger(row.senderId)) invalid();
    const sender = String(row.senderId || '');
    if (!Number.isSafeInteger(row.messageId) || row.messageId < 1 || row.messageId > 2147483647
        || !/^-?[1-9][0-9]{0,18}$/.test(sender) || BigInt(sender) < -(1n << 63n) || BigInt(sender) > (1n << 63n) - 1n
        || !['owner', 'other'].includes(row.speaker) || !bounded(row.text, 4000)
        || !bounded(row.date, 40) || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(row.date)) invalid();
    const date = Date.parse(row.date);
    if (s && ((row.speaker === 'owner') !== (sender === s.ownerId)
        || (BigInt(s.dialogId) > 0 && row.speaker === 'other' && sender !== s.dialogId))) invalid();
    if (!Number.isFinite(date) || date < 0 || date > now + 300000 || seen.has(row.messageId)) invalid();
    seen.add(row.messageId);
    return { message_id: row.messageId, speaker: row.speaker, sender_id: sender,
      body: row.text.trim(), occurred_at: new Date(date).toISOString() };
  });
}
export function search(value = '') {
  if (typeof value !== 'string' || value.length > 200 || value.includes('\0')) invalid();
  return value.trim();
}

export function legacySummary(value, now = Date.now(), s = null) {
  onlyKeys(value, ['summary', 'throughId', 'revision', 'updatedAt']);
  if (s && (BigInt(s.dialogId) <= 0 || s.topicId !== 0)) {
    throw new MemoryError('legacy_summary_private_only');
  }
  if (!bounded(value.summary, 8000)
      || !Number.isSafeInteger(value.throughId) || value.throughId < 0 || value.throughId > 2147483647
      || !Number.isSafeInteger(value.revision) || value.revision < 1 || value.revision > 2147483647
      || !bounded(value.updatedAt, 40)
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value.updatedAt)) invalid();
  const timestamp = Date.parse(value.updatedAt);
  const [year, month, day] = value.updatedAt.slice(0, 10).split('-').map(Number);
  const calendar = new Date(0);calendar.setUTCFullYear(year, month - 1, day);
  if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp > now + 300000
      || calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) invalid();
  return { summary: value.summary.trim(), throughId: value.throughId, revision: value.revision,
    updatedAt: new Date(timestamp).toISOString() };
}
