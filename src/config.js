import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..');
export const DEFAULT_DATA_DIR = path.join(ROOT_DIR, 'data');
export const DEFAULT_PLUGINS_DIR = path.join(ROOT_DIR, 'plugins');

// Used until someone picks their own model. public/app.js shows the same names; a test keeps them equal.
export const DEFAULT_MODELS = {
  openaiApi: 'gpt-6-luna',
  anthropicApi: 'claude-sonnet-5-6',
  deepseekApi: 'deepseek-flash',
  glmApi: 'glm-4.7',
  geminiApi: 'gemini-3.5-flash-lite',
};

// Our earlier defaults, saved into every account. Their makers have shut them down or are about to
// (gpt-4.1-mini: January 14, 2027), so accounts still on one move to the current default.
const OLD_DEFAULT_MODELS = {
  openaiApi: 'gpt-4.1-mini',
  anthropicApi: 'claude-sonnet-4-20250514',
  deepseekApi: 'deepseek-chat',
  glmApi: 'glm-4.5',
  geminiApi: 'gemini-2.5-flash',
};
const OLD_DEEPSEEK_URL = 'https://api.deepseek.com/v1';

function replaceOldDefaults(providers) {
  if (providers.deepseekApi.baseUrl === OLD_DEEPSEEK_URL) providers.deepseekApi.baseUrl = DEFAULT_CONFIG.providers.deepseekApi.baseUrl;
  for (const [key, oldModel] of Object.entries(OLD_DEFAULT_MODELS)) {
    const section = providers[key];
    // Someone else's server may still offer the old name, so only the maker's own address counts.
    if (section.model === oldModel && (section.baseUrl || '') === (DEFAULT_CONFIG.providers[key].baseUrl || '')) {
      section.model = DEFAULT_MODELS[key];
    }
  }
}

export const DEFAULT_BUSINESS = {
  id: 'main-business',
  name: 'My Business',
  mission:
    'Build, maintain, and grow your software and business operations in clear, plain English.',
  workspaces: [],
  notes: '',
  createdAt: '2026-01-01T00:00:00.000Z',
};

export const DEFAULT_CONFIG = {
  port: 4789,
  host: '127.0.0.1',
  activeBusinessId: 'main-business',
  businesses: [DEFAULT_BUSINESS],
  alwaysOn: {
    enabled: true,
    heartbeatIntervalSec: 60,
    selfImproveIntervalMin: 360,
    autonomousSelfModify: true,
  },
  providers: {
    defaultOrder: ['claude-cli', 'codex-cli', 'openai-api'],
    taskRouting: {
      coding: ['claude-cli', 'codex-cli', 'openai-api'],
      operations: ['openai-api', 'claude-cli', 'codex-cli'],
      selfImprove: ['claude-cli', 'codex-cli', 'openai-api'],
    },
    claudeCli: {
      enabled: true,
      command: 'claude',
      model: '',
    },
    codexCli: {
      enabled: true,
      command: 'codex',
      model: '',
    },
    openaiApi: {
      enabled: true,
      model: DEFAULT_MODELS.openaiApi,
      baseUrl: 'https://api.openai.com/v1',
    },
    anthropicApi: {
      enabled: true,
      model: DEFAULT_MODELS.anthropicApi,
    },
    deepseekApi: {
      enabled: true,
      model: DEFAULT_MODELS.deepseekApi,
      baseUrl: 'https://api.deepseek.com',
    },
    glmApi: {
      enabled: true,
      model: DEFAULT_MODELS.glmApi,
      baseUrl: 'https://api.z.ai/api/paas/v4',
    },
    geminiApi: {
      enabled: true,
      model: DEFAULT_MODELS.geminiApi,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    },
    customApi: {
      enabled: true,
      label: 'Custom / OpenRouter API',
      model: '',
      baseUrl: '',
    },
  },
  agent: {
    maxSteps: 10,
    commandTimeoutMs: 60000,
    plainEnglishOnly: true,
  },
};

export function slugifyBusinessId(name) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `biz-${Date.now()}`;
}

export function atomicWriteJson(filePath, data, { flush = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  // flush: make sure the data is really on disk before it replaces the old file (survives power loss).
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flush });
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function deepMerge(base, patch) {
  if (patch === null || patch === undefined) return structuredClone(base);
  if (Array.isArray(patch)) return structuredClone(patch);
  if (typeof patch !== 'object' || typeof base !== 'object' || base === null) {
    return patch;
  }
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      result[key] = deepMerge(base[key], value);
    } else {
      result[key] = value === undefined ? base[key] : structuredClone(value);
    }
  }
  return result;
}

export function maskSecret(value) {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 3)}...${trimmed.slice(-4)}`;
}

export class ConfigManager {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'config.json');
    this.secretsPath = path.join(dataDir, 'secrets.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this._config = this._loadConfig();
    this._secrets = this._loadSecrets();
  }

  _loadConfig() {
    const saved = readJsonSafe(this.configPath, {});
    const merged = deepMerge(DEFAULT_CONFIG, saved);
    replaceOldDefaults(merged.providers);

    if (!Array.isArray(merged.businesses) || merged.businesses.length === 0) {
      merged.businesses = [structuredClone(DEFAULT_BUSINESS)];
    }
    if (!merged.businesses.some((b) => b.id === merged.activeBusinessId)) {
      merged.activeBusinessId = merged.businesses[0].id;
    }

    if (!fs.existsSync(this.configPath)) {
      atomicWriteJson(this.configPath, merged);
    }
    return merged;
  }

  _loadSecrets() {
    const saved = readJsonSafe(this.secretsPath, {});
    return {
      openaiApiKey: saved.openaiApiKey || '',
      anthropicApiKey: saved.anthropicApiKey || '',
      deepseekApiKey: saved.deepseekApiKey || '',
      glmApiKey: saved.glmApiKey || '',
      geminiApiKey: saved.geminiApiKey || '',
      customApiKey: saved.customApiKey || '',
    };
  }

  get() {
    return structuredClone(this._config);
  }

  getSecrets() {
    const pick = (key, envName) => ({
      value: this._secrets[key] || process.env[envName] || '',
      fromEnv: !this._secrets[key] && Boolean(process.env[envName]),
    });
    const openai = pick('openaiApiKey', 'OPENAI_API_KEY');
    const anthropic = pick('anthropicApiKey', 'ANTHROPIC_API_KEY');
    const deepseek = pick('deepseekApiKey', 'DEEPSEEK_API_KEY');
    const glm = pick('glmApiKey', 'GLM_API_KEY');
    const gemini = pick('geminiApiKey', 'GEMINI_API_KEY');
    const custom = pick('customApiKey', 'CUSTOM_API_KEY');
    return {
      openaiApiKey: openai.value,
      openaiApiKeyFromEnv: openai.fromEnv,
      anthropicApiKey: anthropic.value,
      anthropicApiKeyFromEnv: anthropic.fromEnv,
      deepseekApiKey: deepseek.value,
      deepseekApiKeyFromEnv: deepseek.fromEnv,
      glmApiKey: glm.value,
      glmApiKeyFromEnv: glm.fromEnv,
      geminiApiKey: gemini.value,
      geminiApiKeyFromEnv: gemini.fromEnv,
      customApiKey: custom.value,
      customApiKeyFromEnv: custom.fromEnv,
    };
  }

  getPublicConfig() {
    const cfg = this.get();
    const secrets = this.getSecrets();
    const keyMeta = (value, fromEnv) => ({
      saved: Boolean(value),
      preview: maskSecret(value),
      fromEnv: Boolean(fromEnv),
    });
    return {
      ...cfg,
      secrets: {
        hasOpenAiKey: Boolean(secrets.openaiApiKey),
        openAiKeyPreview: maskSecret(secrets.openaiApiKey),
        openAiKeyFromEnv: secrets.openaiApiKeyFromEnv,
        keys: {
          'openai-api': keyMeta(secrets.openaiApiKey, secrets.openaiApiKeyFromEnv),
          'anthropic-api': keyMeta(secrets.anthropicApiKey, secrets.anthropicApiKeyFromEnv),
          'deepseek-api': keyMeta(secrets.deepseekApiKey, secrets.deepseekApiKeyFromEnv),
          'glm-api': keyMeta(secrets.glmApiKey, secrets.glmApiKeyFromEnv),
          'gemini-api': keyMeta(secrets.geminiApiKey, secrets.geminiApiKeyFromEnv),
          'custom-api': keyMeta(secrets.customApiKey, secrets.customApiKeyFromEnv),
        },
      },
    };
  }

  update(patch) {
    const cleanPatch = structuredClone(patch || {});
    delete cleanPatch.secrets;
    this._config = deepMerge(this._config, cleanPatch);
    if (!Array.isArray(this._config.businesses) || this._config.businesses.length === 0) {
      this._config.businesses = [structuredClone(DEFAULT_BUSINESS)];
    }
    if (!this._config.businesses.some((b) => b.id === this._config.activeBusinessId)) {
      this._config.activeBusinessId = this._config.businesses[0].id;
    }
    atomicWriteJson(this.configPath, this._config);
    return this.getPublicConfig();
  }

  updateSecrets(patch) {
    const allowedSecretKeys = [
      'openaiApiKey',
      'anthropicApiKey',
      'deepseekApiKey',
      'glmApiKey',
      'geminiApiKey',
      'customApiKey',
    ];
    if (patch && typeof patch === 'object') {
      for (const key of allowedSecretKeys) {
        if (typeof patch[key] === 'string') {
          this._secrets[key] = patch[key].trim();
        }
      }
    }
    atomicWriteJson(this.secretsPath, this._secrets);
    return this.getPublicConfig();
  }

  // ---- Multi-Business Management ----
  listBusinesses() {
    return structuredClone(this._config.businesses || []);
  }

  getBusiness(id) {
    if (!id) return null;
    const found = (this._config.businesses || []).find((b) => b.id === id);
    return found ? structuredClone(found) : null;
  }

  getActiveBusiness() {
    const active = this.getBusiness(this._config.activeBusinessId);
    if (active) return active;
    return structuredClone(this._config.businesses[0] || DEFAULT_BUSINESS);
  }

  setActiveBusiness(id) {
    const target = this.getBusiness(id);
    if (!target) throw new Error(`Business "${id}" not found.`);
    this._config.activeBusinessId = target.id;
    atomicWriteJson(this.configPath, this._config);
    return target;
  }

  addBusiness({ id, name, mission = '', workspaces = [], notes = '' }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Business name is required.');

    let bizId = slugifyBusinessId(id || cleanName);
    const existingIds = new Set(this._config.businesses.map((b) => b.id));
    if (existingIds.has(bizId)) {
      let suffix = 2;
      while (existingIds.has(`${bizId}-${suffix}`)) suffix += 1;
      bizId = `${bizId}-${suffix}`;
    }

    const biz = {
      id: bizId,
      name: cleanName,
      mission:
        String(mission || '').trim() ||
        `Build, maintain, and grow ${cleanName} software and business operations in clear, plain English.`,
      workspaces: Array.isArray(workspaces)
        ? workspaces.map((w) => String(w).trim()).filter(Boolean)
        : typeof workspaces === 'string'
          ? workspaces.split(/\r?\n/).map((w) => w.trim()).filter(Boolean)
          : [],
      notes: String(notes || '').trim(),
      createdAt: new Date().toISOString(),
    };

    this._config.businesses.push(biz);
    atomicWriteJson(this.configPath, this._config);
    return structuredClone(biz);
  }

  updateBusiness(id, patch) {
    const idx = this._config.businesses.findIndex((b) => b.id === id);
    if (idx === -1) throw new Error(`Business "${id}" not found.`);
    const current = this._config.businesses[idx];
    if (patch.name !== undefined) {
      const cleanName = String(patch.name).trim();
      if (!cleanName) throw new Error('Business name cannot be empty.');
      current.name = cleanName;
    }
    if (patch.mission !== undefined) current.mission = String(patch.mission).trim();
    if (patch.notes !== undefined) current.notes = String(patch.notes).trim();
    if (patch.workspaces !== undefined) {
      current.workspaces = Array.isArray(patch.workspaces)
        ? patch.workspaces.map((w) => String(w).trim()).filter(Boolean)
        : typeof patch.workspaces === 'string'
          ? patch.workspaces.split(/\r?\n/).map((w) => w.trim()).filter(Boolean)
          : [];
    }
    current.updatedAt = new Date().toISOString();
    atomicWriteJson(this.configPath, this._config);
    return structuredClone(current);
  }

  deleteBusiness(id) {
    if (this._config.businesses.length <= 1) {
      throw new Error('You need to keep at least one business in PilotryAI.');
    }
    const before = this._config.businesses.length;
    this._config.businesses = this._config.businesses.filter((b) => b.id !== id);
    if (this._config.businesses.length === before) {
      throw new Error(`Business "${id}" not found.`);
    }
    if (this._config.activeBusinessId === id) {
      this._config.activeBusinessId = this._config.businesses[0].id;
    }
    atomicWriteJson(this.configPath, this._config);
    return {
      deleted: true,
      activeBusinessId: this._config.activeBusinessId,
      businesses: this.listBusinesses(),
    };
  }

  reload() {
    this._config = this._loadConfig();
    this._secrets = this._loadSecrets();
    return this.get();
  }
}
