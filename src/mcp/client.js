import { spawn } from 'node:child_process';
import { safeFetch } from '../net-guard.js';

export class McpClient {
  constructor(config, { validateUrl = null } = {}) {
    this.validateUrl = validateUrl;
    this.config = config;
    this.transport = config.transport || 'stdio'; // 'stdio' | 'http'
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.connected = false;
    this.serverInfo = null;
    this.tools = [];
    this.lastError = null;
    this.sessionId = null;
  }

  async connect() {
    this.lastError = null;
    if (this.transport === 'http') {
      return this._connectHttp();
    }
    return this._connectStdio();
  }

  async _connectStdio() {
    if (!this.config.command) {
      throw new Error('MCP stdio server requires a command.');
    }
    const isWin = process.platform === 'win32';
    const args = Array.isArray(this.config.args) ? this.config.args : [];
    const env = { ...process.env, ...(this.config.env || {}) };

    this.child = spawn(this.config.command, args, {
      shell: isWin && !this.config.command.endsWith('.exe'),
      windowsHide: true,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdout.on('data', (chunk) => this._handleStdout(chunk));
    this.child.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8').trim();
      if (txt) this.lastError = txt.slice(-300);
    });
    this.child.on('exit', (code) => {
      this.connected = false;
      const err = new Error(`MCP server process exited (code ${code}).`);
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(err);
      }
      this.pending.clear();
    });
    this.child.on('error', (err) => {
      this.connected = false;
      this.lastError = err.message;
    });

    const init = await this._sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'pilotryai', version: '1.0.0' },
    });
    this.serverInfo = init?.serverInfo || null;
    this._sendNotification('notifications/initialized', {});

    const toolList = await this._sendRequest('tools/list', {});
    this.tools = Array.isArray(toolList?.tools) ? toolList.tools : [];
    this.connected = true;
    return { serverInfo: this.serverInfo, tools: this.tools };
  }

  _handleStdout(chunk) {
    this.buffer += chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  _sendNotification(method, params) {
    if (!this.child || !this.child.stdin.writable) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this.child.stdin.write(payload, 'utf8');
  }

  async _sendRequest(method, params, timeoutMs = 15000) {
    if (this.transport === 'http') {
      return this._httpRequest(method, params, timeoutMs);
    }
    if (!this.child || !this.child.stdin.writable) {
      throw new Error('MCP stdio server is not connected.');
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(payload, 'utf8');
    });
  }

  async _connectHttp() {
    if (!this.config.url) {
      throw new Error('MCP HTTP server requires a URL.');
    }
    const init = await this._httpRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'pilotryai', version: '1.0.0' },
    });
    this.serverInfo = init?.serverInfo || null;
    try {
      await this._httpRequest('notifications/initialized', {}, 5000, true);
    } catch {
      // Some servers ignore notifications
    }
    const toolList = await this._httpRequest('tools/list', {});
    this.tools = Array.isArray(toolList?.tools) ? toolList.tools : [];
    this.connected = true;
    return { serverInfo: this.serverInfo, tools: this.tools };
  }

  async _httpRequest(method, params, timeoutMs = 15000, isNotification = false) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('MCP HTTP request timed out.')), timeoutMs);
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.config.headers || {}),
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }
    const body = isNotification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: this.nextId++, method, params };

    try {
      const options = { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal };
      const res = this.validateUrl
        ? await safeFetch(this.config.url, options, this.validateUrl)
        : await fetch(this.config.url, options);
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;

      if (isNotification) return null;
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`MCP HTTP error (${res.status}): ${text.slice(0, 300)}`);
      }
      if (!text.trim()) return null;

      // Support both JSON and SSE "data: {...}" responses
      let parsed = null;
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('text/event-stream')) {
        const dataLines = text
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .filter(Boolean);
        if (dataLines.length > 0) {
          parsed = JSON.parse(dataLines[dataLines.length - 1]);
        }
      } else {
        parsed = JSON.parse(text);
      }

      if (parsed?.error) {
        throw new Error(parsed.error.message || JSON.stringify(parsed.error));
      }
      return parsed?.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async callTool(toolName, args = {}) {
    if (!this.connected) {
      await this.connect();
    }
    return this._sendRequest('tools/call', { name: toolName, arguments: args }, 30000);
  }

  async disconnect() {
    this.connected = false;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('MCP client disconnected.'));
    }
    this.pending.clear();
    if (this.child) {
      try { this.child.kill(); } catch { /* ignore */ }
      this.child = null;
    }
  }
}
