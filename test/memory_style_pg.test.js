import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/memory/pg.js';

// Real PostgreSQL check of the style layer. Skipped unless TEST_DATABASE_URL points at a disposable database:
// it drops and recreates the style tables there (never the v1 chat memory tables).
const url = process.env.TEST_DATABASE_URL;
const A = { ownerId: '2000' }, B = { ownerId: '3000' };
const ex = (contextText, replyText, source = 'owner_real') => ({ contextText, replyText, source, quality: source === 'owner_real' ? 3 : 5 });

test('postgres: style layer schema, scope, hybrid search, feedback, facts, digests, retention, deletion', { skip: !url }, async () => {
  const store = await createMemoryStore(url, { embeddings: true });
  try {
    await store.pool.query('DROP TABLE IF EXISTS zg_style_examples, zg_reply_feedback, zg_facts, zg_digests, zg_style_meta');
    await store.init();
    await store.init(); // idempotent
    assert.equal(store.ready, true); assert.equal(store.styleReady, true);
    assert.equal(store.embedding, null); // created on the first embedding response
    const kind = store.vectorAvailable ? 'vector' : 'real';

    const area = 'dialog:42';
    const r1 = await store.addStyleExamples(A, { area, examples: [ex('Пойдём в кино вечером?', 'давай, после семи)'),
      ex('Как дела на работе?', 'норм, завал как обычно'), ex('Купишь хлеба?', 'ок, возьму')] },
    { embeddings: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], retentionDays: 90 });
    assert.deepEqual(r1, { accepted: 3, inserted: 3, embedded: 3 });
    assert.equal(store.embedding.kind, kind); assert.equal(store.embedding.dims, 3);
    // Same pair again: updated, not duplicated; another owner's identical pair is a separate row.
    assert.deepEqual(await store.addStyleExamples(A, { area, examples: [ex('Купишь хлеба?', 'ок, возьму', 'edited_final')] },
      { embeddings: null, retentionDays: 90 }), { accepted: 1, inserted: 0, embedded: 0 });
    await store.addStyleExamples(B, { area, examples: [ex('Пойдём в кино вечером?', 'не могу')] }, { embeddings: null, retentionDays: 90 });

    const text = await store.searchStyle(A, { area, query: 'кино вечером', k: 5 });
    assert.equal(text.mode, 'text'); assert.equal(text.examples[0].replyText, 'давай, после семи)');
    assert.ok(text.examples.every(e => e.replyText !== 'не могу'));
    const hybrid = await store.searchStyle(A, { area, query: 'что с работой', k: 2 }, [0.1, 0.99, 0]);
    assert.equal(hybrid.mode, 'hybrid'); assert.equal(hybrid.examples[0].replyText, 'норм, завал как обычно');
    assert.equal((await store.searchStyle(A, { area: 'other', query: 'кино', k: 5 })).examples.length, 0);
    const bread = (await store.searchStyle(A, { area, query: 'хлеба', k: 1 })).examples[0];
    assert.equal(bread.source, 'edited_final'); assert.equal(bread.quality, 5);

    const fb = await store.addFeedback(A, { area, items: [
      { outcome: 'edited', draftText: 'Да', finalText: 'да, конечно', contextText: 'Придёшь?', editDistance: 9 },
      { outcome: 'rejected', draftText: 'Нет', finalText: null, contextText: null, editDistance: null }],
    examples: [{ contextText: 'Придёшь?', replyText: 'да, конечно', source: 'edited_final', quality: 5 }] },
    { embeddings: [[0.5, 0.5, 0]], retentionDays: 90 });
    assert.equal(fb.accepted, 2); assert.equal(fb.styleExamples, 1); assert.equal(fb.embedded, 1);
    const stored = await store.pool.query('SELECT outcome,edit_distance FROM zg_reply_feedback WHERE owner=$1 ORDER BY id', ['2000']);
    assert.deepEqual(stored.rows, [{ outcome: 'edited', edit_distance: 9 }, { outcome: 'rejected', edit_distance: null }]);

    await store.addFacts(A, { area, facts: [{ subject: 'self', fact: 'Работаю в банке', confidence: 0.9, sourceMsg: '42:7', expiresInDays: null },
      { subject: 'peer', fact: 'Работает в школе учителем', confidence: 0.8, sourceMsg: null, expiresInDays: 90 }] });
    const self = await store.searchFacts(A, { area, subject: 'self', query: 'работаю', k: 5 });
    assert.deepEqual(self.facts.map(f => [f.subject, f.fact, f.expiresAt]), [['self', 'Работаю в банке', null]]);
    const peer = await store.searchFacts(A, { area, subject: 'peer', query: '', k: 5 });
    assert.deepEqual(peer.facts.map(f => f.fact), ['Работает в школе учителем']); assert.ok(peer.facts[0].expiresAt);
    assert.equal((await store.searchFacts(B, { area, subject: 'self', query: '', k: 5 })).facts.length, 0);

    const source = await store.digestSource(A, area, 7);
    assert.ok(source.examples.length >= 3); assert.equal(source.facts.length, 2);
    const saved = await store.saveDigest(A, { area, periodStart: source.periodStart, periodEnd: source.periodEnd, text: 'Итог недели' }, 90);
    assert.deepEqual(await store.latestDigest(A, area), saved); assert.equal(await store.latestDigest(B, area), null);

    // Retention: expired rows are never returned and are purged.
    await store.pool.query(`UPDATE zg_style_examples SET created_at=now()-interval '100 days',expires_at=now()-interval '10 days'
      WHERE owner='2000' AND reply_text='давай, после семи)'`);
    assert.ok((await store.searchStyle(A, { area, query: 'кино вечером', k: 5 })).examples.every(e => e.replyText !== 'давай, после семи)'));
    await store.purgeExpired();
    assert.equal((await store.pool.query(`SELECT count(*)::int AS n FROM zg_style_examples WHERE owner='2000'`)).rows[0].n, 3);

    const del = await store.deleteStyle(A, area);
    assert.deepEqual(del.deleted, { examples: 3, feedback: 2, facts: 2, digests: 1 });
    assert.equal((await store.searchStyle(B, { area, query: 'кино', k: 5 })).examples.length, 1);
    assert.deepEqual((await store.deleteStyle(B, null)).deleted, { examples: 1, feedback: 0, facts: 0, digests: 0 });
  } finally {
    await store.close();
  }
});
