import { DEFAULT_MODELS } from '../config.js';
import { ClaudeCliProvider } from './claude-cli.js';
import { CodexCliProvider } from './codex-cli.js';
import { OpenAiApiProvider } from './openai-api.js';
import { AnthropicApiProvider } from './anthropic-api.js';
import { OpenAiCompatibleProvider } from './compatible-api.js';

// Not a failure: the person never turned this AI on.
const isNotSetUp = (f) =>
  /disabled in settings|No .*(API key|Base URL|model) is configured|Add your OpenAI API key/i.test(f.error) ||
  (f.provider.endsWith('-cli') && /ENOENT|not recognized|command not found/i.test(f.error));

// Why an AI was skipped, in plain English. The raw error can hold part of a key, so it is not shown.
function skipReason(error) {
  const status = Number(error.match(/\((\d{3})\)/)?.[1]) || 0;
  if (/included messages for this month/i.test(error)) return 'your included messages for this month are used up';
  if (/credit|billing|quota|insufficient/i.test(error) || status === 402) return 'the account is out of credit or over its limit';
  if (status === 401 || status === 403) return 'its key was not accepted';
  if (status === 404 || (status === 400 && /model/i.test(error) && /not (found|exist|supported|available)|unknown|invalid model/i.test(error))) return 'its model name is not available';
  if (status === 429) return 'it is getting too many requests right now';
  if (/refusal/i.test(error)) return 'it declined this request';
  if (/timed out/i.test(error)) return 'it took too long to answer';
  return 'it had a problem answering';
}

export class LLMRouter {
  constructor(configManager, customProviders = null, { validateBaseUrl = null } = {}) {
    this.configManager = configManager;
    this.providers = new Map();
    if (customProviders) {
      for (const p of customProviders) {
        this.providers.set(p.id, p);
      }
    } else {
      const defaults = [
        new ClaudeCliProvider(configManager),
        new CodexCliProvider(configManager),
        new AnthropicApiProvider(configManager),
        new OpenAiApiProvider(configManager),
        new OpenAiCompatibleProvider(configManager, {
          id: 'deepseek-api',
          label: 'DeepSeek API',
          configKey: 'deepseekApi',
          secretKey: 'deepseekApiKey',
          defaultModel: DEFAULT_MODELS.deepseekApi,
          defaultBaseUrl: 'https://api.deepseek.com',
          validateBaseUrl,
        }),
        new OpenAiCompatibleProvider(configManager, {
          id: 'glm-api',
          label: 'Zhipu GLM API',
          configKey: 'glmApi',
          secretKey: 'glmApiKey',
          defaultModel: DEFAULT_MODELS.glmApi,
          defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
          validateBaseUrl,
        }),
        new OpenAiCompatibleProvider(configManager, {
          id: 'gemini-api',
          label: 'Google Gemini API',
          configKey: 'geminiApi',
          secretKey: 'geminiApiKey',
          defaultModel: DEFAULT_MODELS.geminiApi,
          defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          validateBaseUrl,
        }),
        new OpenAiCompatibleProvider(configManager, {
          id: 'custom-api',
          label: 'Custom / OpenRouter API',
          configKey: 'customApi',
          secretKey: 'customApiKey',
          defaultModel: '',
          defaultBaseUrl: '',
          validateBaseUrl,
        }),
      ];
      for (const p of defaults) {
        this.providers.set(p.id, p);
      }
    }
    this.lastUsed = null;
  }

  registerProvider(provider) {
    this.providers.set(provider.id, provider);
  }

  getOrder({ taskType = 'general', preferredProvider = null } = {}) {
    const cfg = this.configManager.get();
    const defaultOrder = cfg.providers?.defaultOrder || ['claude-cli', 'codex-cli', 'openai-api'];
    const taskOrder = cfg.providers?.taskRouting?.[taskType] || defaultOrder;
    const list = [];
    if (preferredProvider && preferredProvider !== 'auto') {
      list.push(preferredProvider);
    }
    for (const id of taskOrder) {
      if (!list.includes(id)) list.push(id);
    }
    for (const id of defaultOrder) {
      if (!list.includes(id)) list.push(id);
    }
    for (const id of this.providers.keys()) {
      if (!list.includes(id)) list.push(id);
    }
    return list;
  }

  async checkHealth() {
    const results = [];
    for (const provider of this.providers.values()) {
      try {
        results.push(await provider.checkHealth());
      } catch (err) {
        results.push({
          id: provider.id,
          label: provider.label || provider.id,
          enabled: true,
          available: false,
          status: 'error',
          message: err.message,
        });
      }
    }
    return results;
  }

  async complete({ systemPrompt, messages, tools = [], taskType = 'general', preferredProvider = null, signal, timeoutMs }) {
    const order = this.getOrder({ taskType, preferredProvider });
    const failures = [];

    for (const id of order) {
      const provider = this.providers.get(id);
      if (!provider) continue;
      try {
        const result = await provider.complete({ systemPrompt, messages, tools, signal, timeoutMs });
        this.lastUsed = {
          provider: result.provider,
          model: result.model,
          timestamp: new Date().toISOString(),
          fallbacks: failures,
        };
        return {
          ...result,
          fallbacks: failures,
          label: provider.label || id,
          skipped: failures
            .filter((f) => !isNotSetUp(f))
            .map((f) => ({ provider: f.provider, label: this.providers.get(f.provider).label || f.provider, reason: skipReason(f.error) })),
        };
      } catch (err) {
        failures.push({ provider: id, error: String(err?.message || err) });
      }
    }

    const realFailures = failures.filter((f) => !isNotSetUp(f));
    const shownFailures = realFailures.length > 0 ? realFailures : failures;
    const summary = shownFailures.map((f) => `${f.provider}: ${f.error}`).join(' | ');
    throw new Error(`No AI provider could answer right now. Details: ${summary || 'No providers configured.'}`);
  }

  async testProvider(providerId) {
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error(`Unknown AI provider: ${providerId}`);
    const started = Date.now();
    const res = await provider.complete({
      systemPrompt: 'Reply in plain English with one short sentence confirming you are online.',
      messages: [{ role: 'user', content: 'Say hello and confirm you are online inside PilotryAI.' }],
      timeoutMs: 45000,
    });
    return {
      ok: true,
      provider: res.provider,
      model: res.model,
      durationMs: Date.now() - started,
      reply: res.text,
    };
  }
}
