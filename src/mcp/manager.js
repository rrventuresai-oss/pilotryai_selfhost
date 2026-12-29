import path from 'node:path';
import { DEFAULT_DATA_DIR, atomicWriteJson, readJsonSafe, maskSecret } from '../config.js';
import { McpClient } from './client.js';
import { isTelegramConnectionAttempt, isTelegramMcpServer, isTelegramMcpTool, telegramConnectionError } from '../telegram/routing.js';

function sanitizeId(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || `mcp_${Date.now()}`;
}

function normalizeBearerToken(token) {
  if (typeof token !== 'string') return '';
  return token.trim().replace(/^Bearer\s+/i, '').trim();
}

export class McpManager {
  constructor(dataDir = DEFAULT_DATA_DIR, logger = null, { validateUrl = null } = {}) {
    this.validateUrl = validateUrl;
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'mcp-servers.json');
    this.secretsPath = path.join(dataDir, 'mcp-secrets.json');
    this.logger = logger;
    this.configs = readJsonSafe(this.configPath, []);
    this.secrets = readJsonSafe(this.secretsPath, {});
    this.clients = new Map();
    this.errors = new Map();
  }

  _save() {
    atomicWriteJson(this.configPath, this.configs);
  }

  _saveSecrets() {
    atomicWriteJson(this.secretsPath, this.secrets);
  }

  async init() {
    for (const cfg of this.configs) {
      if (cfg.enabled !== false) {
        await this.reconnectServer(cfg.id).catch(() => {});
      }
    }
  }

  // Without a businessId (desktop), connections are shared by every business.
  _configsFor(businessId) {
    return businessId ? this.configs.filter((c) => c.businessId === businessId) : this.configs;
  }

  // Connections saved before businesses were separated go to one business, never to all of them.
  assignUnowned(businessId) {
    if (this.configs.every((c) => c.businessId)) return;
    this.configs = this.configs.map((c) => (c.businessId ? c : { ...c, businessId }));
    this._save();
  }

  listServers(businessId = null) {
    return this._configsFor(businessId).map((cfg) => {
      const client = this.clients.get(cfg.id);
      const token = this.secrets[cfg.id] || '';
      const tools = (client?.tools || [])
        .filter((t) => !isTelegramMcpServer(cfg) && !isTelegramMcpTool(t))
        .map((t) => ({
          name: t.name,
          registeredName: `mcp__${cfg.id}__${t.name}`,
          description: t.description || '',
        }));
      return {
        ...cfg,
        hasBearerToken: Boolean(token),
        bearerTokenPreview: maskSecret(token),
        connected: Boolean(client?.connected),
        toolCount: tools.length,
        tools,
        serverInfo: client?.serverInfo || null,
        error: this.errors.get(cfg.id) || null,
      };
    });
  }

  listTools(businessId = null) {
    const tools = [];
    for (const cfg of this._configsFor(businessId)) {
      const client = this.clients.get(cfg.id);
      if (!client?.connected) continue;
      for (const tool of client.tools || []) {
        if (isTelegramMcpServer(cfg) || isTelegramMcpTool(tool)) continue;
        const registeredName = `mcp__${cfg.id}__${tool.name}`;
        tools.push({
          name: registeredName,
          description: `[MCP:${cfg.name || cfg.id}] ${tool.description || tool.name}`,
          parameters: tool.inputSchema || { type: 'object', properties: {} },
          source: `mcp:${cfg.id}`,
          execute: async (args) => this.callTool(cfg.id, tool.name, args),
        });
      }
    }
    return tools;
  }

  async addServer(input, businessId = null) {
    if (isTelegramConnectionAttempt(input)) throw telegramConnectionError();
    const baseId = sanitizeId(input.id || input.name);
    let id = baseId;
    if (businessId) {
      // Two businesses can use the same name without replacing each other's connection.
      for (let n = 2; this.configs.some((c) => c.id === id && c.businessId !== businessId); n += 1) id = `${baseId}_${n}`;
    }
    const existingIdx = this.configs.findIndex((c) => c.id === id);

    const headers = input.headers && typeof input.headers === 'object' ? { ...input.headers } : {};
    const token = normalizeBearerToken(input.bearerToken);
    if (token) {
      this.secrets[id] = token;
      this._saveSecrets();
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'authorization') {
          delete headers[key];
        }
      }
    }

    const entry = {
      id,
      ...(businessId ? { businessId } : {}),
      name: input.name || id,
      description: input.description || '',
      transport: input.transport === 'http' ? 'http' : 'stdio',
      command: input.command || '',
      args: Array.isArray(input.args)
        ? input.args
        : typeof input.args === 'string' && input.args.trim()
          ? input.args.trim().split(/\s+/)
          : [],
      env: input.env && typeof input.env === 'object' ? input.env : {},
      url: input.url || '',
      headers,
      enabled: input.enabled !== false,
      addedAt: new Date().toISOString(),
    };

    if (existingIdx >= 0) {
      this.configs[existingIdx] = entry;
    } else {
      this.configs.push(entry);
    }
    this._save();

    if (entry.enabled) {
      try {
        await this.reconnectServer(entry.id);
      } catch (err) {
        this.errors.set(entry.id, err.message);
      }
    }

    return this.listServers().find((s) => s.id === entry.id);
  }

  async removeServer(id, businessId = null) {
    if (!this._configsFor(businessId).some((c) => c.id === id)) return false;
    const client = this.clients.get(id);
    if (client) {
      await client.disconnect();
      this.clients.delete(id);
    }
    this.errors.delete(id);
    if (Object.prototype.hasOwnProperty.call(this.secrets, id)) {
      delete this.secrets[id];
      this._saveSecrets();
    }
    const before = this.configs.length;
    this.configs = this.configs.filter((c) => c.id !== id);
    this._save();
    return this.configs.length !== before;
  }

  async reconnectServer(id, businessId = null) {
    const cfg = this._configsFor(businessId).find((c) => c.id === id);
    if (!cfg) throw new Error(`MCP server "${id}" not found.`);

    const old = this.clients.get(id);
    if (old) {
      await old.disconnect();
      this.clients.delete(id);
    }

    const token = this.secrets[id] || '';
    const clientCfg = {
      ...cfg,
      headers: {
        ...(cfg.headers || {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    };

    const client = new McpClient(clientCfg, { validateUrl: this.validateUrl });
    try {
      const info = await client.connect();
      this.clients.set(id, client);
      this.errors.delete(id);
      if (this.logger) {
        this.logger.logActivity({
          level: 'info',
          category: 'mcp',
          businessId: cfg.businessId || null,
          message: `Connected to MCP tool server "${cfg.name}" (${info.tools.length} tool(s) ready).`,
        });
      }
      return this.listServers().find((s) => s.id === id);
    } catch (err) {
      await client.disconnect();
      this.errors.set(id, err.message);
      throw err;
    }
  }

  async callTool(serverId, toolName, args = {}) {
    if (isTelegramMcpTool({ name: toolName })) throw telegramConnectionError();
    const client = this.clients.get(serverId);
    if (!client) {
      await this.reconnectServer(serverId);
    }
    const active = this.clients.get(serverId);
    return active.callTool(toolName, args);
  }

  async shutdown() {
    for (const client of this.clients.values()) {
      await client.disconnect?.().catch(() => {});
    }
    this.clients.clear();
  }
}
