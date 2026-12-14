/** Shared token-record helpers for both stores. Records are camelCase and never include the hash. */
export const todayUtc = (d = new Date()) => d.toISOString().slice(0, 10);

export const PATCHABLE = ['label', 'note', 'rateLimitPerMin', 'dailyLimit', 'dailyCharBudget'];

export function newTokenRecord({ id, tgId = null, hash, createdAt, label = null, note = null, rateLimitPerMin = null, dailyLimit = null, dailyCharBudget = null, accountIds = [] }) {
  return {
    id, tgId: tgId == null ? null : String(tgId), hash,
    createdAt: createdAt || new Date().toISOString(), revokedAt: null,
    label, note, rateLimitPerMin, dailyLimit, dailyCharBudget,
    lastUsedAt: null, requestCount: 0, dailyDay: null, dailyRequests: 0, dailyChars: 0,
    accountIds: Array.isArray(accountIds) ? accountIds.map(String) : []
  };
}

/** Strip the hash and fill defaults (older JSON files lack the new fields). */
export function publicToken(t) {
  const { hash, ...rest } = newTokenRecord({ ...t, hash: t.hash });
  return { ...rest, revokedAt: t.revokedAt ?? null, lastUsedAt: t.lastUsedAt ?? null, requestCount: t.requestCount ?? 0, dailyDay: t.dailyDay ?? null, dailyRequests: t.dailyRequests ?? 0, dailyChars: t.dailyChars ?? 0 };
}
