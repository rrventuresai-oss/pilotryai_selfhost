import { safeFetch } from '../net-guard.js';
import { buildOpenAiMessages, parseOpenAiToolCalls, prepareToolSpecs } from './tool-format.js';

export class OpenAiCompatibleProvider {
  constructor(configManager, { id, label, configKey, secretKey, defaultModel, defaultBaseUrl, validateBaseUrl = null }) {
    this.id = id;
    this.defaultLabel = label;
    this.label = label;
    this.configKey = configKey;
    this.secretKey = secretKey;
    this.defaultModel = defaultModel;
    this.defaultBaseUrl = defaultBaseUrl;
    this.validateBaseUrl = validateBaseUrl;
    this.configManager = configManager;
  }

  _settings() {
    const cfg = this.configManager.get();
    const secrets = this.configManager.getSecrets();
    const section = cfg.providers?.[this.configKey] || {};
    const rawBase = section.baseUrl || this.defaultBaseUrl || '';
    return {
      enabled: section.enabled ?? true,
      label: section.label || this.defaultLabel,
      model: section.model || this.defaultModel || '',
      baseUrl: String(rawBase).trim().replace(/\/+$/, ''),
      apiKey: secrets[this.secretKey] || '',
      fromEnv: Boolean(secrets[`${this.secretKey}FromEnv`]),
    };
  }

  async checkHealth() {
    const s = this._settings();
    if (!s.enabled) {
      return { id: this.id, label: s.label, enabled: false, available: false, status: 'disabled', message: 'Turned off in settings.' };
    }
    if (!s.apiKey) {
      return {
        id: this.id,
        label: s.label,
        enabled: true,
        available: false,
        status: 'needs_key',
        model: s.model || 'not set',
        baseUrl: s.baseUrl,
        message: `Add your ${s.label} key in AI Brains to turn this on.`,
      };
    }
    if (!s.baseUrl) {
      return {
        id: this.id,
        label: s.label,
        enabled: true,
        available: false,
        status: 'needs_key',
        model: s.model || 'not set',
        baseUrl: '',
        message: `Add the Base URL for ${s.label} in AI Brains.`,
      };
    }
    if (!s.model) {
      return {
        id: this.id,
        label: s.label,
        enabled: true,
        available: false,
        status: 'needs_key',
        model: 'not set',
        baseUrl: s.baseUrl,
        message: `Add a model name for ${s.label} in AI Brains.`,
      };
    }
    return {
      id: this.id,
      label: s.label,
      enabled: true,
      available: true,
      status: 'ready',
      model: s.model,
      baseUrl: s.baseUrl,
      message: s.fromEnv ? 'API key loaded from environment variable.' : `${s.label} key saved and ready.`,
    };
  }

  async complete({ systemPrompt, messages, tools = [], signal, timeoutMs = 120000 }) {
    const s = this._settings();
    if (!s.enabled) throw new Error(`${s.label} is disabled in settings.`);
    if (!s.apiKey) throw new Error(`No API key is configured for ${s.label}.`);
    if (!s.baseUrl) throw new Error(`No Base URL is configured for ${s.label}.`);
    if (!s.model) throw new Error(`No model is configured for ${s.label}.`);

    const endpoint = `${s.baseUrl}/chat/completions`;
    const send = this.validateBaseUrl ? (url, options) => safeFetch(url, options, this.validateBaseUrl) : fetch;

    const { openAiTools, origToSafe, safeToOrig } = prepareToolSpecs(tools);
    const chatMessages = buildOpenAiMessages(systemPrompt, messages, origToSafe, this.id);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`${s.label} request timed out.`)), timeoutMs);
    const onAbort = () => controller.abort(signal.reason || new Error('Cancelled'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const sendReq = async (includeTools) => {
      const payload = {
        model: s.model,
        // DeepSeek thinks by default and then rejects tool steps that do not repeat its thoughts.
        ...(/^https:\/\/api\.deepseek\.com(\/|$)/.test(s.baseUrl) ? { thinking: { type: 'disabled' } } : {}),
        messages: includeTools ? chatMessages : buildOpenAiMessages(
          systemPrompt,
          (messages || []).map((m) => (m.role === 'tool' ? { role: 'user', content: `[TOOL RESULT]\n${m.content}` } : m)),
          origToSafe
        ),
        ...(includeTools && openAiTools.length > 0 ? { tools: openAiTools, tool_choice: 'auto' } : {}),
      };
      const res = await send(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${s.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const bodyText = await res.text();
      let data = null;
      try { data = JSON.parse(bodyText); } catch { /* ignore */ }
      return { res, bodyText, data };
    };

    try {
      let { res, bodyText, data } = await sendReq(openAiTools.length > 0);
      if (!res.ok && res.status === 400 && openAiTools.length > 0 && /tool|function/i.test(bodyText)) {
        // Fallback for third-party compatible endpoints that don't support OpenAI function calling
        ({ res, bodyText, data } = await sendReq(false));
      }

      if (!res.ok) {
        const msg = data?.error?.message || bodyText.slice(0, 300) || `HTTP ${res.status}`;
        throw new Error(`${s.label} error (${res.status}): ${msg}`);
      }

      const choiceMsg = data?.choices?.[0]?.message;
      const text = String(choiceMsg?.content || '').trim();
      const toolCalls = parseOpenAiToolCalls(choiceMsg, safeToOrig, this.id);
      if (!text && toolCalls.length === 0) {
        throw new Error(`${s.label} returned an empty message.`);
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
