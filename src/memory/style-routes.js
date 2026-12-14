// Memory stage 2 routes: style examples, reply feedback, facts, digests. Owner-scoped, off while MEMORY_ENABLED=false.
import { MemoryError } from './validation.js';
import { STYLE_LIMITS, area, styleExamples, styleSearch, feedback, facts, factSearch, digest, derivedExamples,
  buildDigestMessages, digestText } from './style.js';

// No AI: embeddings are skipped (lexical search only) and digests cannot be generated.
const NO_AI = {
  embed: async () => ({ vectors: null, status: 'disabled' }),
  digest: async () => { throw new MemoryError('digest_unavailable', 503); },
};

export function styleStatus(config, memoryStore) {
  return { ready: memoryStore?.styleReady === true, embeddings: config.embeddingsEnabled === true,
    embeddingStorage: memoryStore?.styleReady ? memoryStore.embeddingStorage() : null,
    retentionDays: config.styleRetentionDays,
    limits: { maxBatch: STYLE_LIMITS.maxBatch, maxTextChars: STYLE_LIMITS.maxTextChars, embedChars: STYLE_LIMITS.embedChars,
      maxQueryChars: STYLE_LIMITS.maxQueryChars, maxSearchK: STYLE_LIMITS.maxSearchK, maxSearchChars: STYLE_LIMITS.maxSearchChars,
      maxFactChars: STYLE_LIMITS.maxFactChars, maxFactsK: STYLE_LIMITS.maxFactsK, maxPeriodDays: STYLE_LIMITS.maxPeriodDays,
      maxDigestChars: STYLE_LIMITS.maxDigestChars, maxExamplesPerOwner: STYLE_LIMITS.maxExamplesPerOwner,
      maxFeedbackPerOwner: STYLE_LIMITS.maxFeedbackPerOwner, maxFactsPerOwner: STYLE_LIMITS.maxFactsPerOwner } };
}

export function registerStyle(app, { config, memoryStore, ai, handler, options }) {
  ai = ai || NO_AI;
  const retentionDays = config.styleRetentionDays;
  const big = { ...options, bodyLimit: 1024 * 1024 }; // 50 pairs of up to 4000 characters each
  const embed = async (req, texts) => (texts.length ? ai.embed(req, texts) : { vectors: null, status: 'not_needed' });

  app.post('/v1/memory/style', big, handler(async (req, s) => {
    const input = styleExamples(req.body); // validated before any upstream or storage call
    const e = await embed(req, input.examples.map(x => x.contextText));
    return { ...(await memoryStore.addStyleExamples(s, input, { embeddings: e.vectors, retentionDays })), embedding: e.status };
  }, true, 'owner'));

  app.post('/v1/memory/style/search', options, handler(async (req, s) => {
    const input = styleSearch(req.body);
    const e = await embed(req, [input.query]);
    return { ...(await memoryStore.searchStyle(s, input, e.vectors?.[0] || null)), embedding: e.status };
  }, true, 'owner'));

  app.post('/v1/memory/feedback', big, handler(async (req, s) => {
    const input = feedback(req.body);
    const examples = derivedExamples(input.items);
    const e = await embed(req, examples.map(x => x.contextText));
    return { ...(await memoryStore.addFeedback(s, { ...input, examples }, { embeddings: e.vectors, retentionDays })), embedding: e.status };
  }, true, 'owner'));

  app.post('/v1/memory/facts', options, handler(async (req, s) => memoryStore.addFacts(s, facts(req.body, retentionDays)), true, 'owner'));
  app.post('/v1/memory/facts/search', options, handler(async (req, s) => memoryStore.searchFacts(s, factSearch(req.body)), true, 'owner'));

  app.post('/v1/memory/digest', options, handler(async (req, s) => {
    const input = digest(req.body);
    if (!input.generate) return { generated: false, digest: await memoryStore.latestDigest(s, input.area) };
    const source = await memoryStore.digestSource(s, input.area, input.periodDays);
    if (!source.examples.length && !source.facts.length) return { generated: false, reason: 'no_data', digest: null };
    const answer = await ai.digest(req, buildDigestMessages(source));
    const text = digestText(answer?.text);
    if (!text) throw new MemoryError('digest_failed', 502);
    const saved = await memoryStore.saveDigest(s, { area: input.area, periodStart: source.periodStart, periodEnd: source.periodEnd, text }, retentionDays);
    return { generated: true, digest: saved };
  }, true, 'owner'));

  // Deletion stays available while collection is disabled, as in v1. It never touches the per-chat memory of v1.
  app.delete('/v1/memory/area/:area', options, handler(async (req, s) => memoryStore.deleteStyle(s, area(req.params.area)), false, 'owner'));
  app.delete('/v1/memory/areas', options, handler(async (_req, s) => memoryStore.deleteStyle(s, null), false, 'owner'));
}
