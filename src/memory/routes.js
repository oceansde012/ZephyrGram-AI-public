import { MemoryError, accountPrincipal, scope, onlyKeys, retention, messages, search, legacySummary } from './validation.js';
import { registerStyle, styleStatus } from './style-routes.js';

export function registerMemory(app, { config, memoryStore, authenticate, ai = null }) {
  const path = '/v1/memory/chats/:dialogId/topics/:topicId';
  // scoped: true = owner + chat/topic from the path (v1), 'owner' = owner only (style layer), false = no storage needed.
  const handler = (action, active = true, scoped = true) => async (req, reply) => {
    reply.header('cache-control', 'no-store');
    try {
      const ownerId = accountPrincipal(req.tokenRecord, req.headers);
      if (!scoped) return await action(req, ownerId);
      const s = scoped === 'owner' ? { ownerId } : scope(ownerId, req.params);
      if (!memoryStore) throw new MemoryError('memory_not_configured', 503);
      if (active && config.memoryEnabled !== true) throw new MemoryError('memory_disabled', 503);
      if (!memoryStore.ready || (scoped === 'owner' && memoryStore.styleReady !== true)) throw new MemoryError('memory_starting', 503);
      return await action(req, s);
    } catch (error) {
      // SQL errors may contain private values. Never pass them to the general error logger.
      const known = error instanceof MemoryError;
      return reply.code(known ? error.statusCode : 503).send({ error: {
        type: known && error.statusCode === 429 ? 'rate_limit_error' : known && error.statusCode < 500 ? 'invalid_request_error' : 'server_error',
        code: known ? error.code : 'memory_unavailable',
        message: known ? error.code : 'Memory temporarily unavailable',
      } });
    }
  };
  const options = { preHandler: authenticate, bodyLimit: 256 * 1024 };
  app.get('/v1/memory/status', options, handler(async (req, ownerId) => {
    onlyKeys(req.query || {}, []);
    // Counters are read-only and never include message text; a failed count must not break the status itself.
    const usage = memoryStore?.ready === true && typeof memoryStore.usage === 'function'
      ? await memoryStore.usage(ownerId).catch(() => null) : null;
    return { protocolVersion: 1, ownerId,
      features: { legacyImport: true, style: true },
      storage: { configured: !!memoryStore, ready: memoryStore?.ready === true },
      collectionEnabled: config.memoryEnabled === true,
      limits: { maxScopes: 20, maxMessagesPerScope: 200, maxBatchMessages: 50,
        maxMessageChars: 4000, maxContextMessages: 20, maxContextChars: 6000,
        minRetentionDays: 1, maxRetentionDays: 90, maxLegacySummaryChars: 8000 },
      style: styleStatus(config, memoryStore), usage };
  }, false, false));
  app.post(path + '/consent', options, handler(async (req, s) => {
    onlyKeys(req.body, ['retentionDays']);
    return memoryStore.consent(s, retention(req.body.retentionDays));
  }));
  app.put(path + '/messages', options, handler(async (req, s) => {
    onlyKeys(req.body, ['messages']);
    messages(req.body.messages, Date.now(), s); // validate before reaching storage
    return memoryStore.append(s, req.body.messages);
  }));
  app.post(path + '/import', options, handler(async (req, s) => {
    const record = legacySummary(req.body, Date.now(), s);
    return memoryStore.importSummary(s, record);
  }));
  app.get(path + '/context', options, handler(async (req, s) => {
    onlyKeys(req.query || {}, []);
    return memoryStore.context(s, '');
  }));
  app.post(path + '/context', options, handler(async (req, s) => {
    onlyKeys(req.body, ['query']);
    return memoryStore.context(s, search(req.body.query));
  }));
  // Opt-out/deletion stays available when collection is disabled.
  app.delete(path, options, handler((_req, s) => memoryStore.revoke(s), false));
  registerStyle(app, { config, memoryStore, ai, handler, options });
}
