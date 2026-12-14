import { randomUUID } from 'node:crypto';
import { generateToken, hashToken } from './tokens.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class TelegramClient {
  constructor({ botToken, apiBase }) {
    this.botToken = botToken;
    this.apiBase = apiBase;
  }

  async call(method, params = {}) {
    const res = await fetch(`${this.apiBase}/bot${this.botToken}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15_000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) {
      // Never include the URL (contains the bot token) in errors.
      throw new Error(`Telegram ${method} failed: ${res.status} ${json.description || ''}`.trim());
    }
    return json.result;
  }
}

const HELP =
  'ZephyrGram AI access bot.\n\n' +
  '/request - ask the owner for an API token\n' +
  '/status - show your access status\n' +
  'Owner: /users, /revoke <id|@username>';

/**
 * Handles Telegram updates (webhook). Logs only metadata, never message content.
 */
export class Bot {
  constructor({ config, store, tg, log }) {
    this.config = config;
    this.store = store;
    this.tg = tg;
    this.log = log;
  }

  isOwner(id) {
    return !!this.config.ownerId && String(id) === this.config.ownerId;
  }

  async handleUpdate(update) {
    try {
      if (update.callback_query) return await this.#onCallback(update.callback_query);
      if (update.message?.text) return await this.#onMessage(update.message);
    } catch (err) {
      this.log.error({ err: err.message }, 'bot update failed');
    }
  }

  #send(chatId, text, extra = {}) {
    return this.tg.call('sendMessage', { chat_id: chatId, text, ...extra });
  }

  async #onMessage(msg) {
    if (msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot) return;
    const [rawCmd, ...args] = msg.text.trim().split(/\s+/);
    const cmd = rawCmd.split('@')[0].toLowerCase();
    const from = msg.from;
    const chatId = msg.chat.id;

    switch (cmd) {
      case '/start':
      case '/help':
        return this.#send(chatId, HELP);
      case '/request':
        return this.#request(chatId, from);
      case '/status':
        return this.#status(chatId, from);
      case '/users':
        if (!this.isOwner(from.id)) return this.#send(chatId, 'Owner only.');
        return this.#users(chatId);
      case '/revoke':
        if (!this.isOwner(from.id)) return this.#send(chatId, 'Owner only.');
        return this.#revoke(chatId, args[0]);
      default:
        return this.#send(chatId, HELP);
    }
  }

  async #request(chatId, from) {
    const id = String(from.id);
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ');
    const existing = await this.store.getUser(id);

    if (this.isOwner(id)) {
      await this.store.putUser({ tgId: id, username: from.username || null, name, status: 'approved' });
      return this.#issueToken(id, chatId, from.username);
    }
    if (existing?.status === 'approved') {
      return this.#send(chatId, 'You already have access. If you lost your token, ask the owner to /revoke you, then /request again.');
    }
    if (existing?.status === 'pending') {
      return this.#send(chatId, 'Your request is already waiting for the owner.');
    }
    if (!this.config.ownerId) return this.#send(chatId, 'Bot is not configured (no owner).');

    await this.store.putUser({ tgId: id, username: from.username || null, name, status: 'pending' });
    await this.#send(
      this.config.ownerId,
      `Access request from ${name || 'unknown'}${from.username ? ' (@' + from.username + ')' : ''}\nid: ${id}`,
      {
        reply_markup: {
          inline_keyboard: [[
            { text: 'Approve', callback_data: `approve:${id}` },
            { text: 'Deny', callback_data: `deny:${id}` }
          ]]
        }
      }
    );
    return this.#send(chatId, 'Request sent to the owner. You will get a message when it is decided.');
  }

  async #issueToken(tgId, chatId, label = null) {
    await this.store.revokeUserTokens(tgId);
    const token = generateToken();
    await this.store.addToken({
      id: randomUUID(),
      tgId,
      hash: hashToken(token, this.config.tokenPepper),
      createdAt: new Date().toISOString(),
      label: `telegram:${label || tgId}`
    });
    await this.#send(
      chatId,
      `Your API token (shown once, store it safely):\n<code>${token}</code>\n\nUse it as: Authorization: Bearer &lt;token&gt;`,
      { parse_mode: 'HTML' }
    );
  }

  async #status(chatId, from) {
    const u = await this.store.getUser(String(from.id));
    if (this.isOwner(from.id)) {
      const all = await this.store.listUsers();
      const count = (s) => all.filter((x) => x.status === s).length;
      return this.#send(chatId, `Owner. approved: ${count('approved')}, pending: ${count('pending')}, denied: ${count('denied')}, revoked: ${count('revoked')}`);
    }
    return this.#send(chatId, `Status: ${u ? u.status : 'no request yet (use /request)'}`);
  }

  async #users(chatId) {
    const all = await this.store.listUsers();
    if (!all.length) return this.#send(chatId, 'No users yet.');
    const lines = all.map((u) => `${u.tgId} ${u.username ? '@' + u.username : ''} ${u.name || ''} - ${u.status}`);
    return this.#send(chatId, lines.join('\n'));
  }

  async #revoke(chatId, target) {
    if (!target) return this.#send(chatId, 'Usage: /revoke <id|@username>');
    const all = await this.store.listUsers();
    const t = target.replace(/^@/, '').toLowerCase();
    const user = all.find((u) => u.tgId === target || (u.username && u.username.toLowerCase() === t));
    if (!user) return this.#send(chatId, 'User not found.');
    const n = await this.store.revokeUserTokens(user.tgId);
    await this.store.putUser({ ...user, status: 'revoked' });
    this.#send(user.tgId, 'Your access to ZephyrGram AI was revoked.').catch(() => {});
    return this.#send(chatId, `Revoked ${user.tgId} (${n} token(s)).`);
  }

  async #onCallback(cb) {
    const answer = (text) => this.tg.call('answerCallbackQuery', { callback_query_id: cb.id, text }).catch(() => {});
    if (!this.isOwner(cb.from?.id)) return answer('Owner only.');

    const [action, userId] = String(cb.data || '').split(':');
    if (!['approve', 'deny'].includes(action) || !userId) return answer('Unknown action.');

    const user = await this.store.getUser(userId);
    if (!user) return answer('User not found.');
    if (user.status !== 'pending') return answer(`Already ${user.status}.`);

    const editMsg = (text) =>
      cb.message
        ? this.tg.call('editMessageText', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text }).catch(() => {})
        : null;

    if (action === 'approve') {
      await this.store.putUser({ ...user, status: 'approved' });
      try {
        await this.#issueToken(userId, userId, user.username);
      } catch (err) {
        // DM failed: roll back so the user can request again.
        await this.store.revokeUserTokens(userId);
        await this.store.putUser({ ...user, status: 'pending' });
        this.log.error({ err: err.message }, 'token DM failed');
        return answer('Could not DM the user; still pending.');
      }
      await editMsg(`Approved ${user.name || userId} (${userId}).`);
      return answer('Approved.');
    }

    await this.store.putUser({ ...user, status: 'denied' });
    this.#send(userId, 'Your access request was denied.').catch(() => {});
    await editMsg(`Denied ${user.name || userId} (${userId}).`);
    return answer('Denied.');
  }
}

export { esc };
