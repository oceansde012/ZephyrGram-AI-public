import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { newTokenRecord, publicToken, PATCHABLE } from './shape.js';

/** JSON-file store for local development. Not for multi-instance use. */
export class JsonStore {
  constructor(file) {
    this.file = file;
    this.data = { users: {}, tokens: [] };
    this.queue = Promise.resolve();
  }

  async init() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      this.data = { users: parsed.users || {}, tokens: parsed.tokens || [] };
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      await this.#persist();
    }
  }

  #persist() {
    this.queue = this.queue.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(this.data, null, 2));
      await rename(tmp, this.file);
    });
    return this.queue;
  }

  async getUser(tgId) {
    const u = this.data.users[String(tgId)];
    return u ? { ...u } : null;
  }

  async putUser(user) {
    this.data.users[String(user.tgId)] = { ...user, tgId: String(user.tgId) };
    await this.#persist();
  }

  async listUsers() {
    return Object.values(this.data.users).map((u) => ({ ...u }));
  }

  async addToken(t) {
    this.data.tokens.push(newTokenRecord(t));
    await this.#persist();
  }

  async getTokenByHash(hash) {
    const t = this.data.tokens.find((x) => x.hash === hash && !x.revokedAt);
    return t ? publicToken(t) : null;
  }

  async getToken(id) {
    const t = this.data.tokens.find((x) => x.id === id);
    return t ? publicToken(t) : null;
  }

  async listTokens() {
    return this.data.tokens.map(publicToken);
  }

  async updateToken(id, patch) {
    const t = this.data.tokens.find((x) => x.id === id);
    if (!t) return null;
    for (const k of PATCHABLE) if (k in patch) t[k] = patch[k];
    await this.#persist();
    return publicToken(t);
  }

  async revokeToken(id) {
    const t = this.data.tokens.find((x) => x.id === id);
    if (!t) return null;
    if (!t.revokedAt) {
      t.revokedAt = new Date().toISOString();
      await this.#persist();
    }
    return publicToken(t);
  }

  /** Count one accepted request; rolls the daily counters over when `day` (UTC YYYY-MM-DD) changes. */
  async touchToken(id, day) {
    const t = this.data.tokens.find((x) => x.id === id);
    if (!t) return;
    t.lastUsedAt = new Date().toISOString();
    t.requestCount = (t.requestCount || 0) + 1;
    if (t.dailyDay !== day) { t.dailyDay = day; t.dailyRequests = 0; t.dailyChars = 0; }
    t.dailyRequests += 1;
    await this.#persist();
  }

  async addChars(id, day, n) {
    const t = this.data.tokens.find((x) => x.id === id);
    if (!t || !(n > 0)) return;
    if (t.dailyDay !== day) { t.dailyDay = day; t.dailyRequests = 0; t.dailyChars = 0; }
    t.dailyChars = (t.dailyChars || 0) + n;
    await this.#persist();
  }

  async revokeUserTokens(tgId) {
    let n = 0;
    for (const t of this.data.tokens) {
      if (t.tgId === String(tgId) && !t.revokedAt) {
        t.revokedAt = new Date().toISOString();
        n++;
      }
    }
    if (n) await this.#persist();
    return n;
  }

  async close() {
    await this.queue;
  }
}
