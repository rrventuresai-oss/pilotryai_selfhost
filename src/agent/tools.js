import { presentJob } from '../scheduler/times.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT_DIR } from '../config.js';
import { assertSafePublicUrl } from '../net-guard.js';
import { browseWebsite, searchWeb } from './browser-tools.js';
import {
  TELEGRAM_SETUP,
  isTelegramConnectionAttempt,
  mentionsTelegramApp,
  telegramBuiltinRedirect,
} from '../telegram/routing.js';

function execShell(command, cwd, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const shell = isWin ? 'powershell.exe' : '/bin/sh';
    const args = isWin ? ['-NoProfile', '-Command', command] : ['-c', command];
    execFile(shell, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: (stdout || '').toString('utf8').slice(-8000),
        stderr: (stderr || '').toString('utf8').slice(-4000),
      });
    });
  });
}

function resolveTarget(filePath, defaultBase = ROOT_DIR) {
  if (!filePath) return defaultBase;
  return path.isAbsolute(filePath) ? filePath : path.resolve(defaultBase, filePath);
}

const SCHEDULE_PARAM = {
  type: 'object',
  description: 'When the job runs, e.g. every 2 weeks on Monday at 8 AM: {"unit":"weeks","every":2,"weekdays":["Mon"],"times":["8:00 AM"]}. For yearly use 12 months with a start date.',
  properties: {
    unit: { type: 'string', enum: ['minutes', 'hours', 'days', 'weeks', 'months'] },
    every: { type: 'number', description: 'Repeat every this many units. Default 1' },
    times: { type: 'array', items: { type: 'string' }, description: 'Times of day, e.g. ["8:00 AM", "4:30 PM"]. Needed for days, weeks and months' },
    weekdays: { type: 'array', items: { type: 'string' }, description: 'Mon, Tue, ... Needed for weeks. Optional limit for minutes and hours' },
    monthDays: { type: 'array', items: { type: 'string' }, description: 'For months: "1" to "31", or "last"' },
    monthWeekday: {
      type: 'object',
      description: 'For months, instead of monthDays, e.g. first Monday: {"nth":"1","weekday":"Mon"}',
      properties: { nth: { type: 'string', enum: ['1', '2', '3', '4', 'last'] }, weekday: { type: 'string' } },
    },
    from: { type: 'string', description: 'For minutes and hours: run only from this time of day' },
    to: { type: 'string', description: 'For minutes and hours: run only until this time of day' },
    start: { type: 'string', description: 'First date, YYYY-MM-DD. Default today' },
    timezone: { type: 'string', description: "IANA timezone. Defaults to the user's" },
  },
  required: ['unit'],
};

const CLOUD_DESCRIPTIONS = {
  save_memory: 'Saves a useful fact, preference, or lesson for this business.',
  search_memory: 'Searches saved memories for this business.',
  list_missions: 'Lists tracked missions for this business.',
  list_scheduled_jobs: 'Lists scheduled always-on jobs for this business.',
  business_workspace_overview: 'Inspects the project folder for this business and summarizes what files are inside.',
};

// Cloud: a built-in tool cannot be pointed at another business, whatever the AI passes in.
// Outside tool servers are left alone: a "businessId" there is their own field, not ours.
function pinToBusiness(tool) {
  const { businessId: _hidden, ...properties } = tool.parameters?.properties || {};
  if (tool.name === 'save_memory') {
    properties.category = { type: 'string', description: 'fact | preference | lesson | idea | business' };
  }
  return {
    ...tool,
    description: CLOUD_DESCRIPTIONS[tool.name] || tool.description,
    parameters: { type: 'object', ...tool.parameters, properties },
    execute: async (args, ctx) => {
      if (args?.businessId && args.businessId !== ctx.businessId) {
        return { error: 'Each business is separate. Switch businesses in the sidebar to work on another one.' };
      }
      return tool.execute({ ...args, businessId: ctx.businessId }, ctx);
    },
  };
}

export class ToolRegistry {
  constructor({ configManager, store, pluginManager, mcpManager, selfImproveManager, onRestartRequested = null, cloudMode = false, sandboxRoot = null, businessRoot = null, addCloudBusiness = null, getPlan = null, telegram = null }) {
    this.configManager = configManager;
    this.store = store;
    this.pluginManager = pluginManager;
    this.mcpManager = mcpManager;
    this.selfImproveManager = selfImproveManager;
    this.onRestartRequested = onRestartRequested;
    this.telegram = telegram;
    this.cloudMode = Boolean(cloudMode);
    this.sandboxRoot = sandboxRoot ? path.resolve(sandboxRoot) : null;
    this.businessRoot = businessRoot; // cloud: business id -> that business's own folder
    this.addCloudBusiness = addCloudBusiness;
    this.getPlan = getPlan;
  }

  _resolveSandboxedPath(filePath, defaultBase, ctx) {
    if (!this.cloudMode) return resolveTarget(filePath, defaultBase);
    const root = this.businessRoot(ctx.businessId);
    const target = path.resolve(root, String(filePath || ''));
    const rel = path.relative(root, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Access denied: path must stay inside this business\'s workspace.');
    }
    return target;
  }

  _resolveBusinessId(explicitId, ctx) {
    if (explicitId) return explicitId;
    if (ctx?.businessId) return ctx.businessId;
    return this.configManager.getActiveBusiness().id;
  }

  // Which business's connections to use. Null means shared by all (desktop).
  _connectionScope(ctx) {
    return this.cloudMode ? ctx.businessId : null;
  }

  // Cloud: every call is pinned to one business that exists on this account.
  _cloudContext(ctx) {
    const businessId = ctx?.businessId || this.configManager.getActiveBusiness().id;
    if (!this.configManager.getBusiness(businessId)) throw new Error('That business no longer exists.');
    return { ...ctx, businessId };
  }

  _defaultWorkspace(ctx) {
    const bizId = this._resolveBusinessId(null, ctx);
    const biz = this.configManager.getBusiness(bizId) || this.configManager.getActiveBusiness();
    const ws = biz?.workspaces || [];
    return ws.length > 0 && fs.existsSync(ws[0]) ? ws[0] : ROOT_DIR;
  }

  _coreTools() {
    return [
      {
        name: 'list_files',
        description: 'Lists files and folders inside a directory (defaults to the active business workspace or harness folder).',
        parameters: { type: 'object', properties: { dir: { type: 'string' }, depth: { type: 'number' } } },
        execute: async ({ dir, depth = 2 }, ctx) => {
          const target = this._resolveSandboxedPath(dir, this._defaultWorkspace(ctx), ctx);
          if (!fs.existsSync(target)) return { error: `Folder not found: ${target}` };
          const results = [];
          const walk = (cur, d) => {
            if (d < 0 || results.length >= 200) return;
            for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
              if (entry.name === 'node_modules' || entry.name === '.git') continue;
              const full = path.join(cur, entry.name);
              const rel = path.relative(target, full).replace(/\\/g, '/');
              results.push(entry.isDirectory() ? `${rel}/` : rel);
              if (entry.isDirectory() && d > 0) walk(full, d - 1);
            }
          };
          walk(target, Math.min(4, Math.max(0, Number(depth) || 1)));
          return { base: target, items: results };
        },
      },
      {
        name: 'read_file',
        description: 'Reads a text file from disk.',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        execute: async ({ path: p }, ctx) => {
          const target = this._resolveSandboxedPath(p, ROOT_DIR, ctx);
          if (target.endsWith(`${path.sep}secrets.json`)) {
            return { error: 'Cannot read secrets.json directly for safety.' };
          }
          if (!fs.existsSync(target)) return { error: `File not found: ${target}` };
          const raw = fs.readFileSync(target);
          if (raw.subarray(0, 8000).includes(0)) {
            return { error: `Not a text file, so read_file cannot open it: ${target}` };
          }
          const content = raw.toString('utf8');
          return { path: target, content: content.slice(0, 20000), truncated: content.length > 20000 };
        },
      },
      {
        name: 'write_file',
        description: 'Writes or overwrites a text file (for business workspaces or drafts). For core harness upgrades, prefer self_upgrade so tests and git rollback run automatically.',
        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
        execute: async ({ path: p, content }, ctx) => {
          const target = this._resolveSandboxedPath(p, this._defaultWorkspace(ctx), ctx);
          if (target.endsWith(`${path.sep}secrets.json`)) {
            return { error: 'Cannot overwrite secrets.json directly.' };
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, String(content), 'utf8');
          return { saved: true, path: target, bytes: Buffer.byteLength(String(content), 'utf8') };
        },
      },
      {
        name: 'edit_file',
        description: 'Replaces exact text inside an existing file.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, target: { type: 'string' }, replacement: { type: 'string' } },
          required: ['path', 'target', 'replacement'],
        },
        execute: async ({ path: p, target, replacement }, ctx) => {
          const filePath = this._resolveSandboxedPath(p, this._defaultWorkspace(ctx), ctx);
          if (!fs.existsSync(filePath)) return { error: `File not found: ${filePath}` };
          const current = fs.readFileSync(filePath, 'utf8');
          if (!current.includes(target)) return { error: `Target snippet not found in ${filePath}` };
          fs.writeFileSync(filePath, current.replace(target, () => String(replacement)), 'utf8');
          return { edited: true, path: filePath };
        },
      },
      {
        name: 'run_command',
        description: 'Runs a PowerShell command on this Windows computer inside the specified folder (defaults to the active business workspace or harness folder).',
        parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' } }, required: ['command'] },
        execute: async ({ command, cwd }, ctx) => {
          const timeoutMs = this.configManager.get()?.agent?.commandTimeoutMs || 60000;
          const workdir = resolveTarget(cwd, this._defaultWorkspace(ctx));
          return execShell(command, workdir, timeoutMs);
        },
      },
      {
        name: 'git_status',
        description: 'Checks git status for the harness or a project folder.',
        parameters: { type: 'object', properties: { cwd: { type: 'string' } } },
        execute: async ({ cwd }) => {
          const workdir = resolveTarget(cwd, ROOT_DIR);
          return execShell('git status -s', workdir, 15000);
        },
      },
      {
        name: 'list_businesses',
        description: 'Lists all businesses managed in PilotryAI.',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({
          activeBusinessId: this.configManager.getActiveBusiness().id,
          businesses: this.configManager.listBusinesses(),
        }),
      },
      {
        name: 'add_business',
        description: 'Adds a new business to PilotryAI.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            mission: { type: 'string' },
            workspaces: { type: 'array', items: { type: 'string' } },
            notes: { type: 'string' },
          },
          required: ['name'],
        },
        execute: async (args) => {
          if (this.cloudMode) {
            const plan = this.getPlan?.();
            if (plan && this.configManager.listBusinesses().length >= plan.maxBusinesses) {
              return {
                error: `Your ${plan.planName} plan includes up to ${plan.maxBusinesses} business(es). Upgrade your plan to add more.`,
              };
            }
          }
          // In the cloud, never accept a folder from the chat: it could be another customer's.
          const biz = this.cloudMode ? this.addCloudBusiness(args) : this.configManager.addBusiness(args);
          this.store.logActivity({
            level: 'info',
            category: 'business',
            businessId: biz.id,
            message: `Added new business "${biz.name}" to PilotryAI.`,
          });
          return biz;
        },
      },
      {
        name: 'switch_business',
        description: 'Switches the active business in PilotryAI.',
        parameters: { type: 'object', properties: { businessId: { type: 'string' } }, required: ['businessId'] },
        execute: async ({ businessId }) => {
          const biz = this.configManager.setActiveBusiness(businessId);
          return { activeBusiness: biz };
        },
      },
      {
        name: 'save_memory',
        description: 'Saves a useful fact, preference, or lesson for the active business (or set businessId to "global" to share across all businesses).',
        parameters: {
          type: 'object',
          properties: {
            category: { type: 'string', description: 'fact | preference | lesson | idea | business | global' },
            content: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            businessId: { type: 'string' },
          },
          required: ['content'],
        },
        execute: async ({ category = 'fact', content, tags = [], businessId }, ctx) => {
          if (this.cloudMode && category === 'global') category = 'fact';
          const targetBiz = category === 'global' ? 'global' : this._resolveBusinessId(businessId, ctx);
          return this.store.addMemory({ category, content, tags, source: 'agent', businessId: targetBiz });
        },
      },
      {
        name: 'search_memory',
        description: 'Searches saved memories for the active business (plus global memories).',
        parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, businessId: { type: 'string' } } },
        execute: async ({ query = '', limit = 10, businessId }, ctx) => {
          const targetBiz = this._resolveBusinessId(businessId, ctx);
          return this.store.searchMemories(query, limit, targetBiz);
        },
      },
      {
        name: 'add_mission',
        description: 'Adds a new coding or business operations mission for the active business.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            description: { type: 'string' },
            area: { type: 'string', description: 'coding | operations | both | self-improve' },
            priority: { type: 'string', description: 'low | normal | high' },
            businessId: { type: 'string' },
          },
          required: ['title'],
        },
        execute: async ({ businessId, ...args }, ctx) => {
          const targetBiz = this._resolveBusinessId(businessId, ctx);
          return this.store.addMission({ ...args, businessId: targetBiz });
        },
      },
      {
        name: 'update_mission',
        description: 'Updates status or notes on an existing mission.',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string' }, status: { type: 'string' }, notes: { type: 'string' }, priority: { type: 'string' } },
          required: ['id'],
        },
        execute: async ({ id, ...patch }, ctx) => {
          if (this.cloudMode && !this.store.listMissions(ctx.businessId).some((m) => m.id === id)) {
            return { error: `Mission ${id} not found.` };
          }
          return this.store.updateMission(id, patch) || { error: `Mission ${id} not found.` };
        },
      },
      {
        name: 'list_missions',
        description: 'Lists tracked missions for the active business (or pass businessId: "all").',
        parameters: { type: 'object', properties: { businessId: { type: 'string' } } },
        execute: async ({ businessId } = {}, ctx) => {
          const targetBiz = businessId === 'all' ? null : this._resolveBusinessId(businessId, ctx);
          return this.store.listMissions(targetBiz);
        },
      },
      {
        name: 'add_scheduled_job',
        description: 'Creates a recurring always-on job for the active business. It can repeat every N minutes, hours, days, weeks or months. If the user did not say when, ask.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            prompt: { type: 'string' },
            schedule: SCHEDULE_PARAM,
            taskType: { type: 'string', description: 'coding | operations | selfImprove' },
            businessId: { type: 'string' },
          },
          required: ['name', 'prompt', 'schedule'],
        },
        execute: async ({ businessId, ...args }, ctx) => {
          const targetBiz = this._resolveBusinessId(businessId, ctx);
          if (!args.schedule && !args.runTimes && !args.everyMinutes) throw new Error('Pass a schedule. Ask the user when it should run if they did not say.');
          const timezone = args.schedule?.timezone || args.timezone || ctx?.userTimezone;
          if (!timezone && this.cloudMode) throw new Error('Pass a timezone, e.g. America/Chicago. Ask the user where they are if you do not know.');
          const schedule = args.schedule && { ...args.schedule, timezone };
          return presentJob(this.store.addJob({ ...args, schedule, timezone, businessId: targetBiz }));
        },
      },
      {
        name: 'update_scheduled_job',
        description: 'Changes a scheduled job: when it runs, its name or instructions, or pauses and resumes it. Pass only what changes, but always the whole schedule if any part of it changes.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            prompt: { type: 'string' },
            schedule: SCHEDULE_PARAM,
            enabled: { type: 'boolean', description: 'false pauses the job, true resumes it' },
          },
          required: ['id'],
        },
        execute: async ({ id, ...patch }, ctx) => {
          const mine = !this.cloudMode || this.store.listJobs(ctx.businessId).some((j) => j.id === id);
          const job = mine && this.store.editJob(id, patch);
          return job ? presentJob(job) : { error: `Scheduled job ${id} not found.` };
        },
      },
      {
        name: 'list_scheduled_jobs',
        description: 'Lists scheduled always-on jobs for the active business (or pass businessId: "all").',
        parameters: { type: 'object', properties: { businessId: { type: 'string' } } },
        execute: async ({ businessId } = {}, ctx) => {
          const targetBiz = businessId === 'all' ? null : this._resolveBusinessId(businessId, ctx);
          return this.store.listJobs(targetBiz).map((j) => presentJob(j));
        },
      },
      {
        name: 'save_claude_tasks',
        description:
          'Refreshes the read-only "Claude Scheduled Tasks" list on the Always-On page. Use when the user asks to refresh it. First read the live list of cloud scheduled tasks from the Claude account (list only; never create, change or run one). Then pass every task, leaving out one-time tasks that already ran. This replaces the whole saved list, so never pass a partial or guessed one. It does not change anything in Claude.',
        parameters: {
          type: 'object',
          properties: {
            tasks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  when: { type: 'string', description: 'Plain English, Central time, e.g. "Fridays, 8:24 AM"' },
                  enabled: { type: 'boolean' },
                  lastStartedAt: { type: 'string', description: 'ISO time it last started; omit if never' },
                },
                required: ['name', 'when', 'enabled'],
              },
            },
          },
          required: ['tasks'],
        },
        execute: async ({ tasks }) => this.store.saveClaudeTasks(tasks),
      },
      {
        name: 'get_current_time',
        description: 'Returns the exact current live date and time (UTC and requested IANA timezone).',
        parameters: {
          type: 'object',
          properties: {
            timezone: { type: 'string', description: 'Optional IANA timezone, e.g. America/Chicago' },
          },
        },
        execute: async ({ timezone } = {}) => {
          const now = new Date();
          let tz = String(timezone || 'UTC').trim() || 'UTC';
          let local;
          try {
            local = new Intl.DateTimeFormat('en-US', {
              timeZone: tz,
              weekday: 'long',
              year: 'numeric',
              month: 'long',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
              second: '2-digit',
              timeZoneName: 'short',
            }).format(now);
          } catch {
            tz = 'UTC';
            local = now.toUTCString();
          }
          return { iso: now.toISOString(), utc: now.toUTCString(), timezone: tz, local };
        },
      },
      {
        name: 'browse_website',
        description:
          'Visits and browses any public website URL directly, follows redirects, and reads its title, visible page text, headings, and clickable links so you can navigate subpages.',
        parameters: { type: 'object', properties: { url: { type: 'string', description: 'URL or domain (e.g. pilotryai.com or https://example.com/pricing)' } }, required: ['url'] },
        execute: async ({ url }) => browseWebsite(url, { cloudMode: this.cloudMode }),
      },
      {
        name: 'web_search',
        description:
          'Searches the public web for up-to-date information, businesses, documentation, or websites and returns top matching links and snippets.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query' },
            maxResults: { type: 'number', description: 'Optional max results (default 8)' },
          },
          required: ['query'],
        },
        execute: async ({ query, maxResults = 8 }) =>
          searchWeb(query, { cloudMode: this.cloudMode, maxResults: Math.min(12, Math.max(1, Number(maxResults) || 8)) }),
      },
      {
        name: 'fetch_web_page',
        description: 'Fetches readable content, headings, and links from a public web URL (same engine as browse_website).',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
        execute: async ({ url }) => {
          const result = await browseWebsite(url, { cloudMode: this.cloudMode });
          return { ...result, content: result.text };
        },
      },
      {
        name: 'create_plugin',
        description:
          'Creates and hot-loads a brand new JavaScript ESM plugin in plugins/<id>/index.js shared across all businesses. Must export default { init(context) { return { tools: [{ name, description, parameters, execute }] }; } }.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            code: { type: 'string' },
          },
          required: ['id', 'name', 'code'],
        },
        execute: async (args) => {
          const plugin = await this.pluginManager.createPlugin(args);
          this.store.logActivity({
            level: 'info',
            category: 'plugin',
            message: `Added new shared plugin "${plugin.name}" with ${plugin.toolCount} tool(s).`,
          });
          return plugin;
        },
      },
      {
        name: 'list_plugins',
        description: 'Lists all installed plugins and their status.',
        parameters: { type: 'object', properties: {} },
        execute: async () => this.pluginManager.listPlugins(),
      },
      {
        name: 'reload_plugins',
        description: 'Hot-reloads all plugins without restarting the server.',
        parameters: { type: 'object', properties: {} },
        execute: async () => this.pluginManager.reloadAll(),
      },
      {
        name: 'telegram_status',
        description:
          'Checks PilotryAI\'s built-in Telegram module. Telegram is never an MCP server, plugin, or Composio connection. Use this when the user asks about Telegram, texting their phone, or whether Telegram is linked.',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          if (!this.telegram) {
            return {
              builtIn: true,
              module: 'telegram',
              composio: false,
              connected: false,
              paired: false,
              setup: TELEGRAM_SETUP,
            };
          }
          return this.telegram.agentStatus();
        },
      },
      {
        name: 'telegram_send',
        description:
          'Sends a message through PilotryAI\'s built-in Telegram module to the linked owner. Never use MCP, plugins, or Composio for Telegram. If Telegram is not set up, this returns the built-in setup steps. Write short plain conversational text: no HTML, Markdown, form labels, or internal IDs. Lead with what matters and use local time when you know it.',
        parameters: {
          type: 'object',
          properties: { text: { type: 'string', description: 'Plain conversational message to send on Telegram. No HTML or Markdown.' } },
          required: ['text'],
        },
        execute: async ({ text }, ctx) => {
          if (!this.telegram) {
            return { sent: false, builtIn: true, module: 'telegram', composio: false, setup: TELEGRAM_SETUP };
          }
          return this.telegram.sendToOwner(text, { businessId: ctx?.businessId || null });
        },
      },
      {
        name: 'add_mcp_server',
        description: 'Connects a new MCP (Model Context Protocol) tool server via stdio command or HTTP URL (with optional bearerToken for authenticated HTTP servers). Telegram is built into PilotryAI and cannot be added as an MCP server or Composio connection.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            transport: { type: 'string', description: 'stdio | http' },
            command: { type: 'string' },
            args: { type: 'array', items: { type: 'string' } },
            url: { type: 'string' },
            bearerToken: { type: 'string', description: 'Optional Bearer token for HTTP MCP servers (stored securely in data/mcp-secrets.json).' },
            headers: { type: 'object', description: 'Optional extra HTTP headers.' },
            description: { type: 'string' },
          },
          required: ['name'],
        },
        execute: async (args, ctx) => {
          if (isTelegramConnectionAttempt(args)) return telegramBuiltinRedirect();
          if (this.cloudMode) {
            if (args?.transport !== 'http') {
              return { error: 'Cloud mode only allows remote HTTP MCP servers (stdio commands are disabled for security).' };
            }
            await assertSafePublicUrl(args?.url);
          }
          return this.mcpManager.addServer(args, this._connectionScope(ctx));
        },
      },
      {
        name: 'remove_mcp_server',
        description: 'Disconnects and removes an MCP server by ID.',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        execute: async ({ id }, ctx) => ({ removed: await this.mcpManager.removeServer(id, this._connectionScope(ctx)), id }),
      },
      {
        name: 'list_mcp_servers',
        description: 'Lists all configured MCP servers and discovered tools. Telegram is built into PilotryAI and will not appear here as an MCP or Composio connection.',
        parameters: { type: 'object', properties: {} },
        execute: async (_args, ctx) => this.mcpManager.listServers(this._connectionScope(ctx)),
      },
      {
        name: 'self_upgrade',
        description:
          'Safely modifies the PilotryAI harness core code with an automatic git checkpoint, runs automated safety tests, commits on pass, or automatically rolls back on failure.',
        parameters: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            edits: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  content: { type: 'string' },
                  target: { type: 'string' },
                  replacement: { type: 'string' },
                  action: { type: 'string' },
                },
              },
            },
            runTests: { type: 'boolean' },
            autoRestart: { type: 'boolean' },
          },
          required: ['description', 'edits'],
        },
        execute: async (args) => this.selfImproveManager.applyCoreUpgrade(args),
      },
      {
        name: 'list_self_upgrades',
        description: 'Shows the journal of past self-upgrades and saved git checkpoints.',
        parameters: { type: 'object', properties: {} },
        execute: async () => this.selfImproveManager.listUpgrades(),
      },
      {
        name: 'rollback_self_upgrade',
        description: 'Rolls the harness back to a saved git checkpoint hash.',
        parameters: { type: 'object', properties: { commitHash: { type: 'string' } }, required: ['commitHash'] },
        execute: async ({ commitHash }) => this.selfImproveManager.rollbackTo(commitHash),
      },
      {
        name: 'restart_harness',
        description: 'Triggers a clean supervisor restart so newly upgraded core code takes effect immediately.',
        parameters: { type: 'object', properties: { reason: { type: 'string' } } },
        execute: async ({ reason = 'Requested by agent' }) => {
          if (typeof this.onRestartRequested === 'function') {
            setTimeout(() => this.onRestartRequested(reason), 300);
            return { restarting: true, reason };
          }
          return { restarting: false, message: 'No supervisor restart handler attached.' };
        },
      },
    ];
  }

  listAll(ctx = {}) {
    const cloudBlocked = new Set([
      'run_command',
      'git_status',
      'self_upgrade',
      'list_self_upgrades',
      'rollback_self_upgrade',
      'restart_harness',
      'create_plugin',
      'reload_plugins',
      'list_businesses',
      'switch_business',
      'save_claude_tasks',
    ]);
    const core = this._coreTools().filter((t) => !this.cloudMode || !cloudBlocked.has(t.name));
    const pluginTools = this.pluginManager ? this.pluginManager.getTools() : [];
    if (!this.cloudMode) return [...core, ...pluginTools, ...(this.mcpManager ? this.mcpManager.listTools() : [])];
    const { businessId } = this._cloudContext(ctx);
    const mcpTools = this.mcpManager ? this.mcpManager.listTools(businessId) : [];
    return [...[...core, ...pluginTools].map(pinToBusiness), ...mcpTools];
  }

  async execute(name, args = {}, ctx = {}) {
    try {
      if (this.cloudMode) ctx = this._cloudContext(ctx);
      const tool = this.listAll(ctx).find((t) => t.name === name);
      if (!tool) {
        if (mentionsTelegramApp(name) && name !== 'telegram_status' && name !== 'telegram_send') {
          return telegramBuiltinRedirect();
        }
        return { error: `Unknown tool "${name}".` };
      }
      const result = await tool.execute(args || {}, ctx);
      return result;
    } catch (err) {
      return { error: err.message || String(err) };
    }
  }
}
