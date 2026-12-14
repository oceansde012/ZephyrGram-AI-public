// Memory stage 2 storage. Mixed into PgMemoryStore (see pg.js); every query is bound to the verified owner.
import { readFile } from 'node:fs/promises';
import { STYLE_LIMITS, vectorLiteral, cosine, hybridRank } from './style.js';

const TRGM_INDEXES = [
  'CREATE INDEX IF NOT EXISTS zg_style_examples_trgm ON zg_style_examples USING gin (context_text gin_trgm_ops)',
  'CREATE INDEX IF NOT EXISTS zg_facts_trgm ON zg_facts USING gin (fact gin_trgm_ops)',
];
const COLUMN_LOCK = 'zg_style_examples.embedding';
const FTS = (column, param) => `to_tsvector('simple',${column}) @@ plainto_tsquery('simple',${param})`;
const RANK = (column, param) => `ts_rank(to_tsvector('simple',${column}),plainto_tsquery('simple',${param}),32)`;
const iso = value => (value ? new Date(value).toISOString() : null);

async function embeddingColumn(db) {
  const column = await db.query(`SELECT format_type(a.atttypid,a.atttypmod) AS type FROM pg_attribute a
    WHERE a.attrelid='zg_style_examples'::regclass AND a.attname='embedding' AND NOT a.attisdropped`);
  const type = column.rows[0]?.type;
  if (!type) return null;
  const vector = /^vector\((\d+)\)$/.exec(type);
  if (vector) return { kind: 'vector', dims: Number(vector[1]) };
  if (type !== 'real[]') return { kind: 'unsupported', dims: 0 };
  const meta = await db.query(`SELECT value FROM zg_style_meta WHERE key='embedding_dims'`);
  return { kind: 'real', dims: Number(meta.rows[0]?.value) || 0 };
}

async function insertExamples(db, ownerId, areaName, examples, column, embeddings, retentionDays) {
  if (!examples.length) return { inserted: 0, embedded: 0 };
  const rows = examples.map((e, i) => {
    const vector = column && embeddings?.[i]?.length === column.dims ? vectorLiteral(embeddings[i], column.kind) : null;
    return { context_text: e.contextText, reply_text: e.replyText, source: e.source, quality: e.quality, embedding: vector };
  });
  const cast = column?.kind === 'vector' ? 'vector' : 'real[]';
  const result = await db.query(`INSERT INTO zg_style_examples(owner,area,context_text,reply_text,source,quality,expires_at${column ? ',embedding' : ''})
    SELECT $1,$2,m.context_text,m.reply_text,m.source,m.quality,now()+make_interval(days=>$4)${column ? `,m.embedding::${cast}` : ''}
    FROM jsonb_to_recordset($3::jsonb) AS m(context_text text,reply_text text,source text,quality smallint,embedding text)
    ON CONFLICT (owner,area,md5(context_text),md5(reply_text)) DO UPDATE SET
      quality=GREATEST(zg_style_examples.quality,EXCLUDED.quality),
      source=CASE WHEN EXCLUDED.quality>zg_style_examples.quality THEN EXCLUDED.source ELSE zg_style_examples.source END,
      expires_at=GREATEST(zg_style_examples.expires_at,EXCLUDED.expires_at)${column ? ',embedding=COALESCE(EXCLUDED.embedding,zg_style_examples.embedding)' : ''}
    RETURNING (xmax=0) AS inserted`, [ownerId, areaName, JSON.stringify(rows), retentionDays]);
  await db.query(`DELETE FROM zg_style_examples WHERE owner=$1 AND (expires_at<=now() OR id IN (SELECT id FROM zg_style_examples
    WHERE owner=$1 ORDER BY created_at DESC,id DESC OFFSET $2))`, [ownerId, STYLE_LIMITS.maxExamplesPerOwner]);
  return { inserted: result.rows.filter(r => r.inserted).length, embedded: rows.filter(r => r.embedding).length };
}

export const styleMethods = {
  /** Creates the style tables (idempotent) and probes optional extensions. Never touches the v1 tables. */
  async initStyle() {
    this.styleReady = false;
    const sql = await readFile(new URL('../../migrations/004_memory_style.sql', import.meta.url), 'utf8');
    await this.transaction(db => db.query(sql));
    this.trgm = await this.tryExtension('pg_trgm');
    if (this.trgm) for (const index of TRGM_INDEXES) await this.pool.query(index).catch(() => {});
    // pgvector is only requested when embeddings are enabled; without it embeddings are stored as real[].
    this.vectorAvailable = this.options.embeddings ? await this.tryExtension('vector') : false;
    this.embedding = await embeddingColumn(this.pool);
    this.styleReady = true;
  },
  async tryExtension(name) {
    // CREATE EXTENSION outside a transaction: a refusal (no permission, not installed) must not abort anything else.
    try { await this.pool.query(`CREATE EXTENSION IF NOT EXISTS ${name === 'vector' ? 'vector' : 'pg_trgm'}`); } catch { /* probed below */ }
    try { return (await this.pool.query('SELECT 1 FROM pg_extension WHERE extname=$1', [name])).rowCount > 0; } catch { return false; }
  },
  embeddingStorage() {
    return this.embedding ? (this.embedding.kind === 'vector' ? 'pgvector' : this.embedding.kind === 'real' ? 'real[]' : null)
      : this.vectorAvailable ? 'pgvector' : 'real[]';
  },
  /** The embedding column, created on the first response with that response's dimension. Null = cannot store `dims`. */
  async ensureEmbeddingColumn(dims) {
    if (!Number.isSafeInteger(dims) || dims < 1 || dims > 16000) return null;
    if (!this.embedding) {
      const kind = this.vectorAvailable ? 'vector' : 'real';
      await this.transaction(async db => {
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [COLUMN_LOCK]);
        if (await embeddingColumn(db)) return; // another instance was first
        await db.query(`ALTER TABLE zg_style_examples ADD COLUMN IF NOT EXISTS embedding ${kind === 'vector' ? `vector(${dims})` : 'real[]'}`);
        await db.query(`INSERT INTO zg_style_meta(key,value) VALUES('embedding_dims',$1),('embedding_kind',$2)
          ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`, [String(dims), kind]);
      });
      this.embedding = await embeddingColumn(this.pool);
      // HNSW supports up to 2000 dimensions; larger vectors are scanned within one owner's area only.
      if (this.embedding?.kind === 'vector' && this.embedding.dims <= 2000) {
        await this.pool.query('CREATE INDEX IF NOT EXISTS zg_style_examples_embedding ON zg_style_examples USING hnsw (embedding vector_cosine_ops)').catch(() => {});
      }
    }
    return ['vector', 'real'].includes(this.embedding?.kind) && this.embedding.dims === dims ? this.embedding : null;
  },
  async addStyleExamples(s, input, { embeddings = null, retentionDays }) {
    const dims = embeddings?.find(v => v)?.length;
    const column = dims ? await this.ensureEmbeddingColumn(dims) : null;
    const result = await this.transaction(db => insertExamples(db, s.ownerId, input.area, input.examples, column, embeddings, retentionDays));
    return { accepted: input.examples.length, ...result };
  },
  async searchStyle(s, input, vector = null) {
    const column = vector && ['vector', 'real'].includes(this.embedding?.kind) && this.embedding.dims === vector.length ? this.embedding : null;
    const literal = column ? vectorLiteral(vector, column.kind) : null;
    const rows = await this.transaction(async db => {
      if (this.trgm) await db.query('SET LOCAL pg_trgm.similarity_threshold = 0.2');
      const cos = column?.kind === 'vector' ? 'CASE WHEN embedding IS NULL THEN NULL ELSE 1-(embedding <=> $4::vector) END'
        : column ? 'embedding' : 'NULL';
      const trgm = this.trgm ? 'similarity(context_text,$3)' : '0', fts = RANK('context_text', '$3');
      const select = `SELECT id,context_text,reply_text,source,quality,created_at,${trgm} AS trgm,${fts} AS fts,${cos} AS cos
        FROM zg_style_examples WHERE owner=$1 AND area=$2 AND expires_at>now()`;
      const match = this.trgm ? `(context_text % $3 OR ${FTS('context_text', '$3')})`
        : `(${FTS('context_text', '$3')} OR strpos(lower(context_text),lower($3))>0)`;
      const args = [s.ownerId, input.area, input.query, ...(column?.kind === 'vector' ? [literal] : [])];
      const out = (await db.query(`${select} AND ${match} ORDER BY ${trgm}+${fts} DESC,created_at DESC LIMIT 100`, args)).rows;
      if (column?.kind === 'vector') {
        out.push(...(await db.query(`${select} AND embedding IS NOT NULL ORDER BY embedding <=> $4::vector LIMIT 100`, args)).rows);
      } else if (column) {
        // real[] fallback: the lexical candidates plus the most recent embedded rows, cosine computed below.
        out.push(...(await db.query(`${select} AND embedding IS NOT NULL ORDER BY created_at DESC,id DESC LIMIT 200`, args)).rows);
      }
      return out;
    });
    const candidates = rows.map(row => ({ id: String(row.id), contextText: row.context_text, replyText: row.reply_text,
      source: row.source, quality: Number(row.quality), createdAt: iso(row.created_at), trgm: Number(row.trgm) || 0, fts: Number(row.fts) || 0,
      cos: !column || row.cos === null || row.cos === undefined ? null
        : column.kind === 'vector' ? Number(row.cos) : cosine(row.cos.map(Number), vector) }));
    let used = 0;
    const examples = [];
    for (const c of hybridRank(candidates, { k: input.k, hybrid: !!column })) {
      const size = c.contextText.length + c.replyText.length;
      if (used + size > STYLE_LIMITS.maxSearchChars) continue;
      used += size;
      examples.push({ id: c.id, contextText: c.contextText, replyText: c.replyText, source: c.source, quality: c.quality,
        score: c.score, createdAt: c.createdAt });
    }
    return { kind: 'untrusted_style_examples', instructions: false, area: input.area, mode: column ? 'hybrid' : 'text',
      examples, textCharacters: used };
  },
  async addFeedback(s, input, { embeddings = null, retentionDays }) {
    const dims = embeddings?.find(v => v)?.length;
    const column = dims ? await this.ensureEmbeddingColumn(dims) : null;
    return this.transaction(async db => {
      await db.query(`INSERT INTO zg_reply_feedback(owner,area,draft_text,final_text,outcome,edit_distance,expires_at)
        SELECT $1,$2,m.draft_text,m.final_text,m.outcome,m.edit_distance,now()+make_interval(days=>$4)
        FROM jsonb_to_recordset($3::jsonb) AS m(draft_text text,final_text text,outcome text,edit_distance integer)`,
      [s.ownerId, input.area, JSON.stringify(input.items.map(i => ({ draft_text: i.draftText, final_text: i.finalText,
        outcome: i.outcome, edit_distance: i.editDistance }))), retentionDays]);
      await db.query(`DELETE FROM zg_reply_feedback WHERE owner=$1 AND (expires_at<=now() OR id IN (SELECT id FROM zg_reply_feedback
        WHERE owner=$1 ORDER BY created_at DESC,id DESC OFFSET $2))`, [s.ownerId, STYLE_LIMITS.maxFeedbackPerOwner]);
      const derived = await insertExamples(db, s.ownerId, input.area, input.examples, column, embeddings, retentionDays);
      return { accepted: input.items.length, styleExamples: input.examples.length, embedded: derived.embedded,
        items: input.items.map(i => ({ outcome: i.outcome, editDistance: i.editDistance })) };
    });
  },
  async addFacts(s, input) {
    return this.transaction(async db => {
      const result = await db.query(`INSERT INTO zg_facts(owner,area,subject,fact,confidence,source_msg,expires_at)
        SELECT $1,$2,m.subject,m.fact,m.confidence,m.source_msg,CASE WHEN m.days IS NULL THEN NULL ELSE now()+make_interval(days=>m.days) END
        FROM jsonb_to_recordset($3::jsonb) AS m(subject text,fact text,confidence real,source_msg text,days integer)
        ON CONFLICT (owner,area,subject,md5(lower(fact))) DO UPDATE SET fact=EXCLUDED.fact,confidence=EXCLUDED.confidence,
          source_msg=COALESCE(EXCLUDED.source_msg,zg_facts.source_msg),created_at=now(),expires_at=EXCLUDED.expires_at
        RETURNING (xmax=0) AS inserted`, [s.ownerId, input.area, JSON.stringify(input.facts.map(f => ({ subject: f.subject,
        fact: f.fact, confidence: f.confidence, source_msg: f.sourceMsg, days: f.expiresInDays })))]);
      await db.query(`DELETE FROM zg_facts WHERE owner=$1 AND (expires_at<=now() OR id IN (SELECT id FROM zg_facts
        WHERE owner=$1 ORDER BY created_at DESC,id DESC OFFSET $2))`, [s.ownerId, STYLE_LIMITS.maxFactsPerOwner]);
      return { accepted: input.facts.length, inserted: result.rows.filter(r => r.inserted).length };
    });
  },
  async searchFacts(s, input) {
    const rows = await this.transaction(async db => {
      const base = `SELECT id,subject,fact,confidence,source_msg,created_at,expires_at FROM zg_facts
        WHERE owner=$1 AND area=$2 AND subject=$3 AND (expires_at IS NULL OR expires_at>now())`;
      if (!input.query) {
        return (await db.query(`${base} ORDER BY confidence DESC,created_at DESC,id DESC LIMIT $4`, [s.ownerId, input.area, input.subject, input.k])).rows;
      }
      if (this.trgm) await db.query('SET LOCAL pg_trgm.word_similarity_threshold = 0.3');
      const match = this.trgm ? `($4 <% fact OR ${FTS('fact', '$4')})` : `(${FTS('fact', '$4')} OR strpos(lower(fact),lower($4))>0)`;
      const score = `GREATEST(${this.trgm ? 'word_similarity($4,fact)' : '0'},${RANK('fact', '$4')}*4)`;
      return (await db.query(`${base} AND ${match} ORDER BY ${score} DESC,confidence DESC,created_at DESC LIMIT $5`,
        [s.ownerId, input.area, input.subject, input.query, input.k])).rows;
    });
    return { kind: 'untrusted_facts', instructions: false, area: input.area, subject: input.subject,
      facts: rows.map(r => ({ id: String(r.id), subject: r.subject, fact: r.fact, confidence: Math.round(Number(r.confidence) * 1000) / 1000,
        sourceMsg: r.source_msg, createdAt: iso(r.created_at), expiresAt: iso(r.expires_at) })) };
  },
  async latestDigest(s, areaName) {
    const result = await this.pool.query(`SELECT id,area,period_start,period_end,text,created_at,expires_at FROM zg_digests
      WHERE owner=$1 AND area=$2 AND expires_at>now() ORDER BY created_at DESC,id DESC LIMIT 1`, [s.ownerId, areaName]);
    return result.rows[0] ? digestView(result.rows[0]) : null;
  },
  /** Material for a digest: the newest examples and facts of the period, within the input budget. */
  async digestSource(s, areaName, periodDays) {
    const end = new Date(), start = new Date(end.getTime() - periodDays * 86400000);
    const args = [s.ownerId, areaName, start.toISOString(), end.toISOString()];
    const examples = await this.pool.query(`SELECT context_text,reply_text FROM zg_style_examples WHERE owner=$1 AND area=$2
      AND expires_at>now() AND created_at>=$3 AND created_at<=$4 ORDER BY created_at DESC,id DESC LIMIT 200`, args);
    const facts = await this.pool.query(`SELECT subject,fact FROM zg_facts WHERE owner=$1 AND area=$2
      AND (expires_at IS NULL OR expires_at>now()) AND created_at>=$3 AND created_at<=$4 ORDER BY confidence DESC,created_at DESC LIMIT 100`, args);
    let budget = STYLE_LIMITS.maxDigestInputChars;
    const take = (rows, size) => rows.filter(r => { const n = size(r); if (n > budget) return false; budget -= n; return true; });
    const pickedFacts = take(facts.rows, r => r.fact.length).map(r => ({ subject: r.subject, fact: r.fact }));
    const pickedExamples = take(examples.rows, r => r.context_text.length + r.reply_text.length)
      .map(r => ({ contextText: r.context_text, replyText: r.reply_text }));
    return { area: areaName, periodStart: start.toISOString(), periodEnd: end.toISOString(),
      examples: pickedExamples, facts: pickedFacts };
  },
  async saveDigest(s, record, retentionDays) {
    return this.transaction(async db => {
      const result = await db.query(`INSERT INTO zg_digests(owner,area,period_start,period_end,text,expires_at)
        VALUES($1,$2,$3,$4,$5,now()+make_interval(days=>$6)) RETURNING id,area,period_start,period_end,text,created_at,expires_at`,
      [s.ownerId, record.area, record.periodStart, record.periodEnd, record.text, retentionDays]);
      await db.query(`DELETE FROM zg_digests WHERE owner=$1 AND area=$2 AND (expires_at<=now() OR id IN (SELECT id FROM zg_digests
        WHERE owner=$1 AND area=$2 ORDER BY created_at DESC,id DESC OFFSET $3))`, [s.ownerId, record.area, STYLE_LIMITS.maxDigestsPerArea]);
      return digestView(result.rows[0]);
    });
  },
  /** Deletes the style layer of one area (areaName) or of every area (null). The v1 chat memory is not touched. */
  async deleteStyle(s, areaName = null) {
    return this.transaction(async db => {
      const deleted = {};
      for (const [key, table] of [['examples', 'zg_style_examples'], ['feedback', 'zg_reply_feedback'], ['facts', 'zg_facts'], ['digests', 'zg_digests']]) {
        const result = areaName === null ? await db.query(`DELETE FROM ${table} WHERE owner=$1`, [s.ownerId])
          : await db.query(`DELETE FROM ${table} WHERE owner=$1 AND area=$2`, [s.ownerId, areaName]);
        deleted[key] = result.rowCount;
      }
      return { deleted, area: areaName };
    });
  },
  async purgeExpiredStyle(db) {
    for (const table of ['zg_style_examples', 'zg_reply_feedback', 'zg_digests']) await db.query(`DELETE FROM ${table} WHERE expires_at<=now()`);
    await db.query('DELETE FROM zg_facts WHERE expires_at IS NOT NULL AND expires_at<=now()');
  },
};

function digestView(row) {
  return { kind: 'untrusted_digest', instructions: false, id: String(row.id), area: row.area, periodStart: iso(row.period_start),
    periodEnd: iso(row.period_end), text: row.text, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at) };
}
