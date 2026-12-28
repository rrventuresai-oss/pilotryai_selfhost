import { DEFAULT_MODELS } from '../config.js';
import { prepareToolSpecs } from './tool-format.js';

export class AnthropicApiProvider {
  constructor(configManager) {
    this.id = 'anthropic-api';
    this.label = 'Anthropic Claude API';
    this.configManager = configManager;
  }

  _settings() {
    const cfg = this.configManager.get();
    const secrets = this.configManager.getSecrets();
    return {
      enabled: cfg.providers?.anthropicApi?.enabled ?? true,
      model: cfg.providers?.anthropicApi?.model || DEFAULT_MODELS.anthropicApi,
      apiKey: secrets.anthropicApiKey || '',
      fromEnv: secrets.anthropicApiKeyFromEnv,
    };
  }

  async checkHealth() {
    const s = this._settings();
    if (!s.enabled) {
      return { id: this.id, label: this.label, enabled: false, available: false, status: 'disabled', message: 'Turned off in settings.' };
    }
    if (!s.apiKey) {
      return {
        id: this.id,
        label: this.label,
        enabled: true,
        available: false,
        status: 'needs_key',
        model: s.model,
        message: 'Add your Anthropic Claude API key in AI Brains to turn this on.',
      };
    }
    return {
      id: this.id,
      label: this.label,
      enabled: true,
      available: true,
      status: 'ready',
      model: s.model,
      message: s.fromEnv ? 'API key loaded from environment variable.' : 'Claude API key saved and ready.',
    };
  }

  async complete({ systemPrompt, messages, tools = [], signal, timeoutMs = 120000 }) {
    const s = this._settings();
    if (!s.enabled) throw new Error('Anthropic Claude API is disabled in settings.');
    if (!s.apiKey) throw new Error('No Anthropic Claude API key is configured yet.');

    const { anthropicTools, origToSafe, safeToOrig } = prepareToolSpecs(tools);

    // Anthropic requires strictly alternating user/assistant messages with structured content blocks for tool_use/tool_result
    const formatted = [];
    const pushBlocks = (role, blocks) => {
      if (formatted.length > 0 && formatted[formatted.length - 1].role === role) {
        formatted[formatted.length - 1].content.push(...blocks);
      } else {
        formatted.push({ role, content: [...blocks] });
      }
    };

    for (const msg of messages || []) {
      if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        const blocks = [];
        if (msg.content && String(msg.content).trim()) {
          blocks.push({ type: 'text', text: String(msg.content) });
        }
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: origToSafe.get(tc.name) || tc.name,
            input: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {},
          });
        }
        pushBlocks('assistant', blocks);
      } else if (msg.role === 'tool' && msg.toolCallId) {
        pushBlocks('user', [{
          type: 'tool_result',
          tool_use_id: msg.toolCallId,
          content: String(msg.content ?? ''),
        }]);
      } else if (msg.role === 'tool') {
        pushBlocks('user', [{ type: 'text', text: `[TOOL RESULT]\n${msg.content}` }]);
      } else {
        const role = msg.role === 'assistant' ? 'assistant' : 'user';
        pushBlocks(role, [{ type: 'text', text: String(msg.content ?? '') }]);
      }
    }
    // A long chat is cut to its latest messages, which can leave a reply first. Claude needs a user message first.
    while (formatted[0]?.role === 'assistant') formatted.shift();
    if (formatted.length === 0) {
      formatted.push({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Anthropic request timed out.')), timeoutMs);
    const onAbort = () => controller.abort(signal.reason || new Error('Cancelled'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': s.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: s.model,
          max_tokens: 16000, // current models think first, and that counts toward this limit,
          ...(systemPrompt && systemPrompt.trim() ? { system: systemPrompt } : {}),
          ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
          messages: formatted,
        }),
        signal: controller.signal,
      });

      const bodyText = await res.text();
      let data = null;
      try { data = JSON.parse(bodyText); } catch { /* ignore */ }

      if (!res.ok) {
        const msg = data?.error?.message || bodyText.slice(0, 300) || `HTTP ${res.status}`;
        throw new Error(`Anthropic API error (${res.status}): ${msg}`);
      }

      if (data?.stop_reason === 'refusal') throw new Error('Anthropic API declined this request (refusal).');

      const contentBlocks = Array.isArray(data?.content) ? data.content : [];
      const text = contentBlocks
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
      const toolCalls = contentBlocks
        .filter((b) => b?.type === 'tool_use' && b.name)
        .map((b, idx) => ({
          id: b.id || `toolu_${Date.now()}_${idx}`,
          name: safeToOrig.get(b.name) || b.name,
          arguments: b.input && typeof b.input === 'object' ? b.input : {},
        }));

      if (!text && toolCalls.length === 0) {
        throw new Error('Anthropic API returned an empty message.');
      }

      return {
        text,
        toolCalls,
        provider: this.id,
        model: data?.model || s.model,
        usage: data?.usage || null,
        raw: data,
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
}
