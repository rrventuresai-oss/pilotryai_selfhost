// Telegram is a built-in PilotryAI module. It is never an MCP server,
// plugin, or Composio connection.

export const TELEGRAM_SETUP =
  'Telegram is built into PilotryAI. Open AI Brains, use the Telegram card, paste the bot token and numeric user ID, then send the pairing code to the bot from your phone. Do not connect Telegram through MCP, plugins, or Composio.';

export function mentionsTelegramApp(value) {
  // Treat _, -, and / as separators so TELEGRAM_SEND_MESSAGE and telegram-bot still match.
  const text = String(value || '').replace(/[_/-]+/g, ' ');
  return /\btelegram\b/i.test(text) || /\bt\.me\b/i.test(text);
}

function collectStrings(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string' || typeof value === 'number') {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
  return out;
}

export function isTelegramConnectionAttempt(input = {}) {
  // Match the connection identity, not a catalog blurb that happens to list many apps.
  return collectStrings({
    id: input.id,
    name: input.name,
    url: input.url,
    command: input.command,
    args: input.args,
  }).some((field) => mentionsTelegramApp(field));
}

export function isTelegramMcpServer(cfg = {}) {
  return isTelegramConnectionAttempt(cfg);
}

export function isTelegramMcpTool(tool = {}) {
  return (
    mentionsTelegramApp(tool.name) ||
    mentionsTelegramApp(tool.registeredName) ||
    mentionsTelegramApp(tool.description)
  );
}

export function telegramBuiltinRedirect(extra = {}) {
  return {
    error: TELEGRAM_SETUP,
    builtIn: true,
    module: 'telegram',
    composio: false,
    ...extra,
  };
}

export function telegramConnectionError() {
  const err = new Error(TELEGRAM_SETUP);
  err.status = 400;
  return err;
}
