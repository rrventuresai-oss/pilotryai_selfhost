import { DEFAULT_MODELS } from '../config.js';
import { buildOpenAiMessages, parseOpenAiToolCalls, prepareToolSpecs } from './tool-format.js';

export class OpenAiApiProvider {
  constructor(configManager) {
    this.id = 'openai-api';
    this.label = 'OpenAI API';
    this.configManager = configManager;
  }

  _settings() {
    const cfg = this.configManager.get();
    const secrets = this.configManager.getSecrets();
    return {
      enabled: cfg.providers?.openaiApi?.enabled ?? true,
      model: cfg.providers?.openaiApi?.model || DEFAULT_MODELS.openaiApi,
      baseUrl: (cfg.providers?.openaiApi?.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey: secrets.openaiApiKey || '',
      fromEnv: secrets.openaiApiKeyFromEnv,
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
        message: 'Add your OpenAI API key in AI Brains settings to turn this on.',
      };
    }
    return {
      id: this.id,
      label: this.label,
      enabled: true,
      available: true,
      status: 'ready',
      model: s.model,
      message: s.fromEnv ? 'API key loaded from Windows environment variable.' : 'API key saved and ready.',
    };
  }

  async complete({ systemPrompt, messages, tools = [], signal, timeoutMs = 120000 }) {
    const s = this._settings();
    if (!s.enabled) throw new Error('OpenAI API is disabled in settings.');
    if (!s.apiKey) throw new Error('No OpenAI API key is configured yet.');

    const { openAiTools, origToSafe, safeToOrig } = prepareToolSpecs(tools);
    const chatMessages = buildOpenAiMessages(systemPrompt, messages, origToSafe);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('OpenAI request timed out.')), timeoutMs);
    const onAbort = () => controller.abort(signal.reason || new Error('Cancelled'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      const sendCompletion = async (reasoningEffort) => {
        const payload = {
          model: s.model,
          messages: chatMessages,
          ...(openAiTools.length > 0 ? { tools: openAiTools, tool_choice: 'auto' } : {}),
          ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
        };
        const res = await fetch(`${s.baseUrl}/chat/completions`, {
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
        try {
          data = JSON.parse(bodyText);
        } catch {
          // leave null
        }
        return { res, bodyText, data };
      };

      const initialReasoning = openAiTools.length > 0 && /^gpt-[56]/i.test(s.model) ? 'none' : undefined;
      let { res, bodyText, data } = await sendCompletion(initialReasoning);
      if (!res.ok && res.status === 400 && /reasoning_effort/i.test(bodyText)) {
        ({ res, bodyText, data } = await sendCompletion(initialReasoning === undefined ? 'none' : undefined));
      }

      if (!res.ok) {
        const msg = data?.error?.message || bodyText.slice(0, 300) || `HTTP ${res.status}`;
        throw new Error(`OpenAI API error (${res.status}): ${msg}`);
      }

      const choiceMsg = data?.choices?.[0]?.message;
      const text = String(choiceMsg?.content || '').trim();
      const toolCalls = parseOpenAiToolCalls(choiceMsg, safeToOrig);
      if (!text && toolCalls.length === 0) {
        throw new Error('OpenAI API returned an empty message.');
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
