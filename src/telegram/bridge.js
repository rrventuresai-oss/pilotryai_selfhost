import crypto from 'node:crypto';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from '../config.js';
import { prepareTelegramText } from './format.js';
import { TELEGRAM_SETUP } from './routing.js';

const MAX_WRONG_CODES = 5;
const MAX_RECENT_OUTBOUND = 8;
const newCode = () => crypto.randomBytes(4).toString('hex').toUpperCase();

export function splitMessage(text, max = 4000) {
  const parts = [];
  let rest = String(text || '').trim() || '(No reply text.)';
  while (rest.length > max) {
    const newline = rest.lastIndexOf('\n', max);
    const cut = newline > max / 2 ? newline : max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

// Two-way Telegram chat. Only the one linked private chat can reach the agent.
export class TelegramBridge {
  constructor({ dataDir, filePath = null, businessId = null, store, configManager, agentEngine, apiBase = 'https://api.telegram.org' }) {
    // With a businessId (cloud) this bot only ever talks to that business. Without one it follows the active business.
    Object.assign(this, { store, configManager, agentEngine, apiBase, businessId });
    this.filePath = filePath || path.join(dataDir, 'telegram.json'); // holds the token; ignored by Git
    this.outboundPath = this.filePath.replace(/\.json$/i, '') + '-outbound.json';
    this.state = readJsonSafe(this.filePath, {});
    this.pairCode = newCode();
    this.wrongCodes = 0;
    this.error = null;
    this.abort = null;
    this.queue = Promise.resolve();
  }

  status() {
    return {
      connected: Boolean(this.state.token),
      botUsername: this.state.botUsername || null,
      userId: this.state.userId || this.state.ownerId || null,
      paired: Boolean(this.state.ownerId),
      pairCode: this.state.token && !this.state.ownerId ? this.pairCode : null,
      error: this.error,
    };
  }

  // Agent-facing status. Never includes the bot token.
  agentStatus() {
    const status = this.status();
    let setup = TELEGRAM_SETUP;
    if (status.connected && !status.paired) {
      setup = `Telegram is connected as @${status.botUsername || 'your bot'}, but it is not paired yet. Open AI Brains and send the pairing code to the bot from user ID ${status.userId}.`;
    } else if (status.paired) {
      setup = 'Telegram is linked. Use telegram_send to message the owner on Telegram.';
    }
    return {
      builtIn: true,
      module: 'telegram',
      composio: false,
      ...status,
      setup,
    };
  }

  _scopeBusinessId(explicit = null) {
    return explicit || this.businessId || this.configManager.getActiveBusiness()?.id || 'main-business';
  }

  _readOutbound() {
    const list = readJsonSafe(this.outboundPath, []);
    return Array.isArray(list) ? list : [];
  }

  // One shared bot follows the active business, so history is kept per business.
  recentOutbound(businessId = null) {
    const scope = this._scopeBusinessId(businessId);
    return this._readOutbound().filter((item) => (item?.businessId || 'main-business') === scope);
  }

  _rememberOutbound(text, businessId) {
    const scope = this._scopeBusinessId(businessId);
    const next = this._readOutbound();
    next.push({
      at: new Date().toISOString(),
      text: String(text || '').slice(0, 800),
      businessId: scope,
    });
    const kept = [];
    const counts = new Map();
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const item = next[i];
      const key = item?.businessId || 'main-business';
      const n = counts.get(key) || 0;
      if (n >= MAX_RECENT_OUTBOUND) continue;
      counts.set(key, n + 1);
      kept.push(item);
    }
    kept.reverse();
    atomicWriteJson(this.outboundPath, kept);
  }

  async sendToOwner(text, { businessId = null } = {}) {
    const status = this.agentStatus();
    const message = String(text || '').trim();
    if (!message) return { sent: false, ...status, error: 'Pass the Telegram message text.' };
    if (!status.connected) return { sent: false, ...status };
    if (!status.paired) return { sent: false, ...status };
    const chatId = this.state.ownerId || this.state.userId;
    const scope = this._scopeBusinessId(businessId);
    await this._send(chatId, message, scope);
    this.store.logActivity({
      level: 'info',
      category: 'settings',
      businessId: scope,
      message: 'Sent a Telegram message to the linked owner.',
    });
    return { sent: true, botUsername: status.botUsername, builtIn: true, module: 'telegram', composio: false };
  }

  _save() {
    atomicWriteJson(this.filePath, this.state);
  }

  async _api(method, body = {}, { token = this.state.token, signal } = {}) {
    let json;
    try {
      const timeout = AbortSignal.timeout(40000);
      const res = await fetch(`${this.apiBase}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      json = await res.json();
    } catch {
      // Never pass on the original error: it could include the URL, which has the token in it.
      throw new Error('Could not reach Telegram.');
    }
    if (!json.ok) throw new Error(`Telegram said: ${json.description || 'unknown error'}`);
    return json.result;
  }

  async connect(rawToken, rawUserId) {
    const token = String(rawToken || '').trim();
    if (!/^\d+:[\w-]+$/.test(token)) throw new Error('That does not look like a Telegram bot token.');
    const userId = String(rawUserId || '').trim();
    if (!/^[1-9]\d{0,14}$/.test(userId)) throw new Error('Your Telegram user ID should be numbers only, not your @username.');
    const me = await this._api('getMe', {}, { token });
    this.stop();
    this.state = { token, botUsername: me.username, userId: Number(userId) };
    this.pairCode = newCode();
    this.wrongCodes = 0;
    this.error = null;
    this._save();
    this.start();
    return this.status();
  }

  disconnect() {
    this.stop();
    this.state = {};
    this.error = null;
    this._save();
    return this.status();
  }

  start() {
    if (!this.state.token || this.abort) return;
    this.abort = new AbortController();
    this._poll(this.abort.signal);
  }

  stop() {
    this.abort?.abort();
    this.abort = null;
  }

  async _poll(signal) {
    while (!signal.aborted) {
      try {
        const updates = await this._api(
          'getUpdates',
          { offset: this.state.offset || 0, timeout: 25, allowed_updates: ['message'] },
          { signal }
        );
        if (signal.aborted) return;
        this.error = null;
        for (const update of updates) {
          // Saved first, so a restart mid-task never runs the same request twice.
          this.state.offset = update.update_id + 1;
          this._save();
          this.queue = this.queue
            .then(() => (signal.aborted ? null : this._handle(update.message)))
            .catch((err) => { this.error = err.message; });
        }
      } catch (err) {
        if (signal.aborted) return;
        this.error = err.message;
        await new Promise((resolve) => setTimeout(resolve, 5000).unref());
      }
    }
  }

  async _send(chatId, text, businessId = null) {
    // Always plain text: parse_mode would drop the message if a "<" or "&" is left unescaped.
    const plain = prepareTelegramText(text) || '(No reply text.)';
    for (const part of splitMessage(plain)) await this._api('sendMessage', { chat_id: chatId, text: part });
    this._rememberOutbound(plain, businessId);
  }

  async _handle(msg) {
    if (msg?.chat?.type !== 'private' || !msg.from) return;
    // Only the saved user ID gets any reply, even if someone else has the link code.
    if (msg.from.id !== (this.state.userId || this.state.ownerId)) return;
    const chatId = msg.chat.id;
    const text = String(msg.text || '').trim();

    if (!this.state.ownerId) {
      const code = text.replace(/^\/start\s*/, '').toUpperCase();
      if (code === this.pairCode) {
        this.state.ownerId = msg.from.id;
        this._save();
        this.store.logActivity({ level: 'info', category: 'settings', businessId: this.businessId, message: 'Telegram is linked to your phone.' });
        return this._send(chatId, "You're linked! Text me here anytime. Send /new to start a fresh chat.", this._scopeBusinessId());
      }
      if (code && ++this.wrongCodes >= MAX_WRONG_CODES) {
        this.pairCode = newCode();
        this.wrongCodes = 0;
      }
      return this._send(chatId, 'Send the link code shown on the AI Brains page in PilotryAI.', this._scopeBusinessId());
    }

    const businessId = this._scopeBusinessId();
    if (!text) return this._send(chatId, 'I can only read text messages here for now.', businessId);
    if (text === '/start') return this._send(chatId, "I'm here. What do you need?", businessId);
    if (text === '/new') {
      this.state.conversationId = null;
      this._save();
      return this._send(chatId, 'Fresh chat started. What do you need?', businessId);
    }

    let conv = this.state.conversationId && this.store.getConversation(this.state.conversationId);
    if (!conv || conv.businessId !== businessId) {
      conv = this.store.createConversation(`Telegram: ${text.slice(0, 40)}`, businessId);
      this.state.conversationId = conv.id;
      this._save();
    }

    const typing = () => this._api('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    typing();
    const timer = setInterval(typing, 5000);
    let reply;
    try {
      reply = (await this.agentEngine.runTurn({ conversationId: conv.id, businessId, userMessage: text })).reply;
    } catch {
      reply = 'Something went wrong on that one. Check the activity feed in PilotryAI for details.';
    } finally {
      clearInterval(timer);
    }
    return this._send(chatId, reply, businessId);
  }
}
