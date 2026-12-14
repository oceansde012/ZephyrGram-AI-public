import { readFile } from 'node:fs/promises';
import { MemoryError, scope, retention, messages, search, legacySummary } from './validation.js';
import { styleMethods } from './style-pg.js';

const keys = s => [s.ownerId, s.dialogId, s.topicId];
const checked = s => scope(s.ownerId, s);

export class PgMemoryStore {
  constructor(pool, options = {}) {
    this.pool = pool; this.options = options; this.ready = false;
    this.styleReady = false; this.trgm = false; this.vectorAvailable = false; this.embedding = null;
  }
  async init() {
    this.ready = false;
    await this.transaction(async db => {
      for (const migration of ['001_chat_memory.sql', '002_legacy_summary.sql']) {
        await db.query(await readFile(new URL('../../migrations/' + migration, import.meta.url), 'utf8'));
      }
    });
    this.ready = true;
    // The style layer is separate: if its setup fails, chat memory keeps working and the setup is retried later.
    await this.initStyle().catch(() => { this.styleReady = false; });
  }
  async transaction(action) {
    const db = await this.pool.connect();
    try { await db.query('BEGIN'); const result = await action(db); await db.query('COMMIT'); return result; }
    catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
    finally { db.release(); }
  }
  async consent(s, days = 30) {
    s = checked(s); days = retention(days);
    return this.transaction(async db => {
      // One owner lock serializes the per-owner scope limit across instances.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [s.ownerId]);
      const existing = await db.query(`SELECT 1 FROM zg_memory_chats WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3`, keys(s));
      if (!existing.rowCount) {
        const count = await db.query('SELECT count(*) AS n FROM zg_memory_chats WHERE owner_id=$1', [s.ownerId]);
        if (Number(count.rows[0].n) >= 20) throw new MemoryError('memory_chat_limit', 409);
      }
      await db.query(`INSERT INTO zg_memory_chats(owner_id, dialog_id, topic_id, retention_days)
        VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,dialog_id,topic_id)
        DO UPDATE SET retention_days=EXCLUDED.retention_days,consented_at=now()`, [...keys(s), days]);
      // Shortening retention affects stored rows immediately. Increasing it does not resurrect deleted data.
      await db.query(`UPDATE zg_memory_messages SET expires_at=LEAST(expires_at,occurred_at+make_interval(days=>$4))
        WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3`, [...keys(s), days]);
      await db.query(`DELETE FROM zg_memory_messages WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 AND expires_at<=now()`, keys(s));
      await db.query(`UPDATE zg_memory_legacy_summaries SET expires_at=LEAST(expires_at,imported_at+make_interval(days=>$4))
        WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3`, [...keys(s), days]);
      await db.query(`DELETE FROM zg_memory_legacy_summaries WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 AND expires_at<=now()`, keys(s));
      return { enabled: true, retentionDays: days, maxMessages: 200 };
    });
  }
  async append(s, input) {
    s = checked(s); const rows = messages(input, Date.now(), s);
    return this.transaction(async db => {
      // Locking consent prevents a concurrent revoke/retention update being missed by a write.
      const consent = await db.query(`SELECT retention_days FROM zg_memory_chats
        WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 FOR UPDATE`, keys(s));
      if (!consent.rowCount) throw new MemoryError('memory_consent_required', 409);
      const result = await db.query(`INSERT INTO zg_memory_messages(owner_id,dialog_id,topic_id,message_id,speaker,sender_id,body,occurred_at,expires_at)
        SELECT $1,$2,$3,m.message_id,m.speaker,m.sender_id,m.body,m.occurred_at,m.occurred_at+make_interval(days=>$5)
        FROM jsonb_to_recordset($4::jsonb) AS m(message_id integer,speaker text,sender_id bigint,body text,occurred_at timestamptz)
        WHERE m.occurred_at+make_interval(days=>$5)>now()
        ON CONFLICT(owner_id,dialog_id,topic_id,message_id) DO UPDATE
        SET speaker=EXCLUDED.speaker,sender_id=EXCLUDED.sender_id,body=EXCLUDED.body,occurred_at=EXCLUDED.occurred_at,
          expires_at=EXCLUDED.expires_at,ingested_at=now()`, [...keys(s), JSON.stringify(rows), consent.rows[0].retention_days]);
      await db.query(`DELETE FROM zg_memory_messages WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 AND
        (expires_at<=now() OR message_id NOT IN (SELECT message_id FROM zg_memory_messages
          WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 AND expires_at>now()
          ORDER BY occurred_at DESC,message_id DESC LIMIT 200))`, keys(s));
      return { accepted: result.rowCount };
    });
  }
  async context(s, query = '') {
    s = checked(s); query = search(query);
    const consent = await this.pool.query(`SELECT 1 FROM zg_memory_chats WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3`, keys(s));
    if (!consent.rowCount) throw new MemoryError('memory_consent_required', 409);
    const result = await this.pool.query(`SELECT message_id,speaker,sender_id,body,occurred_at FROM zg_memory_messages
      WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 AND expires_at>now()
        AND ($4='' OR to_tsvector('simple',body) @@ plainto_tsquery('simple',$4) OR strpos(lower(body),lower($4))>0)
      ORDER BY CASE WHEN $4='' THEN 0 ELSE ts_rank(to_tsvector('simple',body),plainto_tsquery('simple',$4)) END DESC,
        occurred_at DESC,message_id DESC LIMIT 20`, [...keys(s), query]);
    let used = 0; const selected = [];
    for (const row of result.rows) {
      if (used + row.body.length > 6000) continue;
      used += row.body.length;
      selected.push({ messageId: row.message_id, speaker: row.speaker, senderId: String(row.sender_id), text: row.body,
        date: new Date(row.occurred_at).toISOString() });
    }
    const notes = await this.pool.query(`SELECT summary,through_id,revision,source_updated_at FROM zg_memory_legacy_summaries
      WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 AND expires_at>now()`, keys(s));
    return { kind: 'untrusted_chat_history', instructions: false, chatType: BigInt(s.dialogId) > 0 ? 'private' : 'group',
      dialogId: s.dialogId, topicId: s.topicId, messages: selected, bodyCharacters: used,
      notes: notes.rows.map(row => ({kind: 'untrusted_legacy_summary',source: 'local_autoreply_summary',speakers: 'mixed_unknown',
        text: row.summary,throughId: row.through_id,revision: row.revision,updatedAt: new Date(row.source_updated_at).toISOString()})) };
  }
  async importSummary(s, input) {
    s = checked(s); const record = legacySummary(input, Date.now(), s);
    const metadata = row => ({revision: row.revision, throughId: row.through_id,
      updatedAt: new Date(row.source_updated_at).toISOString()});
    return this.transaction(async db => {
      const consent = await db.query(`SELECT retention_days FROM zg_memory_chats
        WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 FOR UPDATE`, keys(s));
      if (!consent.rowCount) throw new MemoryError('memory_consent_required', 409);
      const previous = await db.query(`SELECT summary,through_id,revision,source_updated_at FROM zg_memory_legacy_summaries
        WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3 FOR UPDATE`, keys(s));
      const old = previous.rows[0];
      if (old) {
        if (Date.parse(record.updatedAt) < new Date(old.source_updated_at).getTime()
            || record.revision < old.revision || record.throughId < old.through_id) {
          return {imported: false, ...metadata(old), reason: 'stale_summary'};
        }
        if (record.revision === old.revision) {
          const same = record.summary === old.summary && record.throughId === old.through_id
            && Date.parse(record.updatedAt) === new Date(old.source_updated_at).getTime();
          return {imported: false, ...metadata(old), reason: same ? 'unchanged' : 'revision_conflict'};
        }
      }
      const written = await db.query(`INSERT INTO zg_memory_legacy_summaries
        (owner_id,dialog_id,topic_id,summary,through_id,revision,source_updated_at,imported_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,now(),now()+make_interval(days=>$8))
        ON CONFLICT(owner_id,dialog_id,topic_id) DO UPDATE SET summary=EXCLUDED.summary,
          through_id=EXCLUDED.through_id,revision=EXCLUDED.revision,source_updated_at=EXCLUDED.source_updated_at,
          imported_at=EXCLUDED.imported_at,expires_at=EXCLUDED.expires_at
        WHERE zg_memory_legacy_summaries.revision<EXCLUDED.revision
          AND zg_memory_legacy_summaries.source_updated_at<=EXCLUDED.source_updated_at
          AND zg_memory_legacy_summaries.through_id<=EXCLUDED.through_id
        RETURNING through_id,revision,source_updated_at`, [...keys(s), record.summary, record.throughId, record.revision,
        record.updatedAt, consent.rows[0].retention_days]);
      if (written.rowCount) return {imported: true, ...metadata(written.rows[0])};
      // Defensive fallback if a writer outside this API changed the row concurrently.
      const current = await db.query(`SELECT through_id,revision,source_updated_at FROM zg_memory_legacy_summaries
        WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3`, keys(s));
      return {imported: false, ...metadata(current.rows[0]), reason: 'stale_summary'};
    });
  }
  async revoke(s) {
    s = checked(s);
    const result = await this.pool.query(`DELETE FROM zg_memory_chats WHERE owner_id=$1 AND dialog_id=$2 AND topic_id=$3`, keys(s));
    return { enabled: false, deleted: result.rowCount > 0 };
  }
  /** Read-only counters for the owner's status gauge: per chat/topic messages, summary and expiry. No message text. */
  async usage(ownerId) {
    const o = scope(ownerId, { dialogId: '1', topicId: '0' }).ownerId;
    const chats = await this.pool.query(`SELECT c.dialog_id,c.topic_id,c.retention_days,c.consented_at,
        (SELECT count(*) FROM zg_memory_messages m WHERE m.owner_id=c.owner_id AND m.dialog_id=c.dialog_id
           AND m.topic_id=c.topic_id AND m.expires_at>now())::int AS messages,
        (SELECT max(m.expires_at) FROM zg_memory_messages m WHERE m.owner_id=c.owner_id AND m.dialog_id=c.dialog_id
           AND m.topic_id=c.topic_id AND m.expires_at>now()) AS messages_until,
        (SELECT s.expires_at FROM zg_memory_legacy_summaries s WHERE s.owner_id=c.owner_id AND s.dialog_id=c.dialog_id
           AND s.topic_id=c.topic_id AND s.expires_at>now()) AS summary_until,
        (SELECT char_length(s.summary) FROM zg_memory_legacy_summaries s WHERE s.owner_id=c.owner_id AND s.dialog_id=c.dialog_id
           AND s.topic_id=c.topic_id AND s.expires_at>now()) AS summary_chars
      FROM zg_memory_chats c WHERE c.owner_id=$1 ORDER BY c.dialog_id,c.topic_id LIMIT 20`, [o]);
    const iso = v => (v ? new Date(v).toISOString() : null);
    const result = { scopes: chats.rows.length, chats: chats.rows.map(r => ({ dialogId: String(r.dialog_id), topicId: r.topic_id,
      retentionDays: r.retention_days, consentedAt: iso(r.consented_at), messages: r.messages, messagesUntil: iso(r.messages_until),
      summaryChars: r.summary_chars ?? 0, summaryUntil: iso(r.summary_until) })) };
    if (this.styleReady) {
      const q = async (table, extra = '') => Number((await this.pool.query(
        `SELECT count(*) AS n FROM ${table} WHERE owner=$1 AND (expires_at IS NULL OR expires_at>now())${extra}`, [o])).rows[0].n);
      result.style = { examples: await q('zg_style_examples'), feedback: await q('zg_reply_feedback'),
        factsSelf: await q('zg_facts', " AND subject='self'"), factsPeer: await q('zg_facts', " AND subject='peer'") };
    }
    return result;
  }
  async purgeExpired() {
    await this.transaction(async db => {
      await db.query('DELETE FROM zg_memory_messages WHERE expires_at<=now()');
      await db.query('DELETE FROM zg_memory_legacy_summaries WHERE expires_at<=now()');
      if (this.styleReady) await this.purgeExpiredStyle(db);
    });
  }
  async close() { await this.pool.end(); this.ready = false; }
}

Object.assign(PgMemoryStore.prototype, styleMethods);

/** options.embeddings: request pgvector (CREATE EXTENSION vector) because embeddings are enabled. */
export async function createMemoryStore(connectionString, options = {}) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 10000,
    query_timeout: 12000, statement_timeout: 10000, idleTimeoutMillis: 20000 });
  pool.on('error', () => {}); // no connection strings or message bodies in logs
  return new PgMemoryStore(pool, options);
}
