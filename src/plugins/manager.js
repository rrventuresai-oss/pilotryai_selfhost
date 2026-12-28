import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_PLUGINS_DIR } from '../config.js';

function sanitizePluginId(id) {
  return String(id || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export class PluginManager {
  constructor(pluginsDir = DEFAULT_PLUGINS_DIR, contextFactory = () => ({})) {
    this.pluginsDir = pluginsDir;
    this.contextFactory = contextFactory;
    this.plugins = new Map(); // id -> { id, manifest, tools, jobs, routes, loadedAt, status, error }
    fs.mkdirSync(this.pluginsDir, { recursive: true });
  }

  async reloadAll() {
    this.plugins.clear();
    if (!fs.existsSync(this.pluginsDir)) return this.listPlugins();

    const entries = fs.readdirSync(this.pluginsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pluginDir = path.join(this.pluginsDir, entry.name);
      await this._loadPluginDir(entry.name, pluginDir);
    }
    return this.listPlugins();
  }

  async _loadPluginDir(dirName, pluginDir) {
    const manifestPath = path.join(pluginDir, 'plugin.json');
    const entryPath = path.join(pluginDir, 'index.js');

    let manifest = { id: dirName, name: dirName, description: '', version: '1.0.0', enabled: true };
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = { ...manifest, ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')) };
      } catch (err) {
        this.plugins.set(dirName, {
          id: dirName,
          manifest,
          tools: [],
          jobs: [],
          routes: [],
          status: 'error',
          error: `Invalid plugin.json: ${err.message}`,
          loadedAt: new Date().toISOString(),
        });
        return;
      }
    }

    if (manifest.enabled === false) {
      this.plugins.set(manifest.id || dirName, {
        id: manifest.id || dirName,
        manifest,
        tools: [],
        jobs: [],
        routes: [],
        status: 'disabled',
        error: null,
        loadedAt: new Date().toISOString(),
      });
      return;
    }

    if (!fs.existsSync(entryPath)) {
      this.plugins.set(manifest.id || dirName, {
        id: manifest.id || dirName,
        manifest,
        tools: [],
        jobs: [],
        routes: [],
        status: 'error',
        error: 'Missing index.js entry file.',
        loadedAt: new Date().toISOString(),
      });
      return;
    }

    try {
      const moduleUrl = `${pathToFileURL(entryPath).href}?v=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const mod = await import(moduleUrl);
      let loaded = mod.default || mod;
      if (typeof loaded === 'function') {
        loaded = await loaded(this.contextFactory(manifest));
      } else if (typeof loaded?.init === 'function') {
        const initResult = await loaded.init(this.contextFactory(manifest));
        if (initResult && typeof initResult === 'object') {
          loaded = { ...loaded, ...initResult };
        }
      }

      const tools = Array.isArray(loaded?.tools) ? loaded.tools : [];
      for (const t of tools) {
        if (!t || typeof t.name !== 'string' || typeof t.execute !== 'function') {
          throw new Error('Each plugin tool must have a string "name" and an "execute" function.');
        }
      }

      const id = manifest.id || dirName;
      this.plugins.set(id, {
        id,
        manifest,
        tools: tools.map((t) => ({ ...t, source: `plugin:${id}` })),
        jobs: Array.isArray(loaded?.jobs) ? loaded.jobs : [],
        routes: Array.isArray(loaded?.routes) ? loaded.routes : [],
        status: 'active',
        error: null,
        loadedAt: new Date().toISOString(),
      });
    } catch (err) {
      const id = manifest.id || dirName;
      this.plugins.set(id, {
        id,
        manifest,
        tools: [],
        jobs: [],
        routes: [],
        status: 'error',
        error: err.message,
        loadedAt: new Date().toISOString(),
      });
    }
  }

  listPlugins() {
    return Array.from(this.plugins.values()).map((p) => ({
      id: p.id,
      name: p.manifest.name || p.id,
      description: p.manifest.description || '',
      version: p.manifest.version || '1.0.0',
      enabled: p.manifest.enabled !== false,
      status: p.status,
      error: p.error,
      loadedAt: p.loadedAt,
      toolCount: p.tools.length,
      tools: p.tools.map((t) => ({ name: t.name, description: t.description || '' })),
    }));
  }

  getTools() {
    const out = [];
    for (const p of this.plugins.values()) {
      if (p.status !== 'active') continue;
      for (const t of p.tools) {
        out.push(t);
      }
    }
    return out;
  }

  async createPlugin({ id, name, description = '', code, version = '1.0.0' }) {
    const safeId = sanitizePluginId(id || name);
    if (!safeId) throw new Error('Plugin needs a valid name or ID.');
    if (!code || typeof code !== 'string') throw new Error('Plugin code (index.js) is required.');

    const pluginDir = path.join(this.pluginsDir, safeId);
    const existed = fs.existsSync(pluginDir);
    const backupDir = `${pluginDir}.backup_${Date.now()}`;

    if (existed) {
      fs.cpSync(pluginDir, backupDir, { recursive: true });
    }

    try {
      fs.mkdirSync(pluginDir, { recursive: true });
      const manifest = {
        id: safeId,
        name: name || safeId,
        description,
        version,
        enabled: true,
        createdAt: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(pluginDir, 'index.js'), code, 'utf8');

      await this._loadPluginDir(safeId, pluginDir);
      const loaded = this.plugins.get(safeId);
      if (!loaded || loaded.status !== 'active') {
        throw new Error(loaded?.error || 'Plugin failed validation while loading.');
      }

      if (existed && fs.existsSync(backupDir)) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }

      return this.listPlugins().find((p) => p.id === safeId);
    } catch (err) {
      // Roll back broken plugin so harness stays healthy
      if (fs.existsSync(pluginDir)) {
        fs.rmSync(pluginDir, { recursive: true, force: true });
      }
      if (existed && fs.existsSync(backupDir)) {
        fs.renameSync(backupDir, pluginDir);
        await this._loadPluginDir(safeId, pluginDir);
      } else {
        this.plugins.delete(safeId);
      }
      throw new Error(`Plugin "${safeId}" was not activated because it had an error: ${err.message}`);
    }
  }
}
