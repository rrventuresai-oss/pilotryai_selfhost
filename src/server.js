import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigManager, DEFAULT_DATA_DIR, DEFAULT_PLUGINS_DIR, ROOT_DIR } from './config.js';
import { describeSchedule, presentJob } from './scheduler/times.js';
import { Store } from './store.js';
import { LLMRouter } from './llm/router.js';
import { McpManager } from './mcp/manager.js';
import { PluginManager } from './plugins/manager.js';
import { SelfImproveManager } from './self-improve/manager.js';
import { ToolRegistry } from './agent/tools.js';
import { AgentEngine } from './agent/engine.js';
import { AlwaysOnScheduler } from './scheduler/daemon.js';
import { TelegramBridge } from './telegram/bridge.js';
import { MAX_AUDIO_BYTES, transcribeAudio } from './llm/transcribe.js';
import { handleFilesRequest } from './workspace-files.js';
import { failResponse, isTrustedDesktopRequest, parseRequestUrl } from './http-guard.js';

const __filename = fileURLToPath(import.meta.url);
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const RESTART_EXIT_CODE = 75;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

// Returns null when the upload is over the limit.
async function readUpload(req, maxBytes) {
  if (Number(req.headers['content-length']) > maxBytes) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function serveStatic(res, pathname) {
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, cleanPath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(resolved).on('error', () => res.destroy()).pipe(res);
  return true;
}

export async function createHarnessServer(options = {}) {
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const pluginsDir = options.pluginsDir || DEFAULT_PLUGINS_DIR;
  const configManager = new ConfigManager(dataDir);
  const store = new Store(dataDir);
  const llmRouter = options.llmRouter || new LLMRouter(configManager);
  const mcpManager = new McpManager(dataDir, store);

  let server = null;
  let scheduler = null;
  const sseClients = new Set();

  const isSupervised = () =>
    process.env.PILOTRYAI_SUPERVISED === '1' ||
    process.env.SOLO_COMMAND_SUPERVISED === '1';

  const broadcast = (event) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const requestRestart = (reason = 'Requested') => {
    store.logActivity({
      level: 'info',
      category: 'system',
      message: `Restarting PilotryAI (${reason}).`,
    });
    broadcast({ type: 'restarting', reason, timestamp: new Date().toISOString() });
    if (options.onRestart) {
      options.onRestart(reason);
      return;
    }
    if (isSupervised()) {
      setTimeout(() => process.exit(RESTART_EXIT_CODE), 200);
    }
  };

  const pluginManager = new PluginManager(pluginsDir, () => ({
    configManager,
    store,
    dataDir,
    pluginsDir,
  }));

  const selfImproveManager = new SelfImproveManager({
    repoDir: options.repoDir || ROOT_DIR,
    store,
    onRestartRequested: requestRestart,
  });

  const toolRegistry = new ToolRegistry({
    configManager,
    store,
    pluginManager,
    mcpManager,
    selfImproveManager,
    onRestartRequested: requestRestart,
  });

  const agentEngine = new AgentEngine({
    configManager,
    store,
    llmRouter,
    toolRegistry,
    pluginManager,
    mcpManager,
  });

  agentEngine.on('event', (evt) => broadcast(evt));

  scheduler = new AlwaysOnScheduler({
    configManager,
    store,
    agentEngine,
    onHeartbeat: (info) => broadcast({ type: 'heartbeat', ...info }),
    getTelegram: () => telegram,
  });

  const telegram = new TelegramBridge({
    dataDir,
    store,
    configManager,
    agentEngine,
    apiBase: options.telegramApiBase,
  });
  toolRegistry.telegram = telegram;
  agentEngine.telegram = telegram;

  // Runs only after the port is ours, so a second copy never connects tools or runs jobs.
  let ready = null;
  const startServices = async () => {
    await pluginManager.reloadAll();
    if (!options.skipMcpInit) {
      await mcpManager.init().catch(() => {});
    }
    telegram.start();
    if (!options.disableScheduler) {
      scheduler.start();
    }
  };

  const startedAt = new Date().toISOString();

  server = http.createServer(async (req, res) => {
    const url = parseRequestUrl(req);
    if (!url) return sendJson(res, 400, { error: 'Bad request address.' });
    const pathname = url.pathname;
    const method = req.method || 'GET';
    const bizFilter = url.searchParams.get('businessId') || null;

    try {
      if (pathname.startsWith('/api/') && !isTrustedDesktopRequest(req, { host: configManager.get().host })) {
        return sendJson(res, 403, { error: 'Blocked: this request did not come from the PilotryAI dashboard.' });
      }

      // ---- SSE Event Stream ----
      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        const keepalive = setInterval(() => {
          try {
            res.write(': keepalive\n\n');
          } catch {
            clearInterval(keepalive);
            sseClients.delete(res);
          }
        }, 15000);
        req.on('close', () => {
          clearInterval(keepalive);
          sseClients.delete(res);
        });
        return;
      }

      // ---- Status & Always-On ----
      if (pathname === '/api/status' && method === 'GET') {
        const cfg = configManager.get();
        const activeBiz = configManager.getActiveBusiness();
        const scopeBiz = bizFilter || activeBiz.id;
        return sendJson(res, 200, {
          ok: true,
          name: 'PilotryAI',
          version: '1.1.0',
          startedAt,
          activeBusinessId: activeBiz.id,
          businesses: configManager.listBusinesses(),
          alwaysOnEnabled: Boolean(cfg.alwaysOn?.enabled),
          autonomousSelfModify: Boolean(cfg.alwaysOn?.autonomousSelfModify),
          busy: agentEngine.busy,
          lastHeartbeatAt: scheduler.lastHeartbeatAt,
          lastProviderUsed: llmRouter.lastUsed,
          pluginCount: pluginManager.listPlugins().filter((p) => p.status === 'active').length,
          mcpConnectedCount: mcpManager.listServers().filter((s) => s.connected).length,
          toolCount: toolRegistry.listAll().length,
          openMissionCount: store.listMissions(scopeBiz).filter((m) => m.status !== 'done').length,
          activity: store.listActivity(30, bizFilter === 'all' ? 'all' : scopeBiz),
        });
      }

      if (pathname === '/api/always-on/toggle' && method === 'POST') {
        const body = await readBody(req);
        const cur = Boolean(configManager.get().alwaysOn?.enabled);
        const next = body.enabled !== undefined ? Boolean(body.enabled) : !cur;
        configManager.update({ alwaysOn: { enabled: next } });
        const msg = next
          ? 'Always-On mode is now ON. PilotryAI will run scheduled jobs and self-improvement checks automatically.'
          : 'Always-On mode is paused. I will only act when you message me.';
        store.logActivity({ level: 'info', category: 'system', message: msg });
        broadcast({ type: 'always_on', enabled: next, message: msg });
        return sendJson(res, 200, { ok: true, enabled: next, message: msg });
      }

      if (pathname === '/api/restart' && method === 'POST') {
        requestRestart('Manual restart from dashboard');
        return sendJson(res, 200, {
          ok: true,
          supervised: isSupervised(),
          message: isSupervised()
            ? 'Restarting now — the dashboard will reconnect in a moment.'
            : 'Started directly without supervisor; restart from your terminal or tray launcher.',
        });
      }

      // Everything below may need plugins and tools, so wait for startup to finish.
      if (pathname.startsWith('/api/')) await ready;

      // ---- Multi-Business Management ----
      if (pathname === '/api/businesses' && method === 'GET') {
        return sendJson(res, 200, {
          activeBusinessId: configManager.getActiveBusiness().id,
          businesses: configManager.listBusinesses(),
        });
      }
      if (pathname === '/api/businesses' && method === 'POST') {
        const body = await readBody(req);
        const business = configManager.addBusiness(body);
        if (body.setActive !== false) {
          configManager.setActiveBusiness(business.id);
        }
        store.logActivity({
          level: 'info',
          category: 'business',
          businessId: business.id,
          message: `Added new business "${business.name}" to PilotryAI.`,
        });
        broadcast({ type: 'business_changed', activeBusinessId: configManager.getActiveBusiness().id });
        return sendJson(res, 201, {
          business,
          activeBusinessId: configManager.getActiveBusiness().id,
          businesses: configManager.listBusinesses(),
        });
      }
      if (pathname === '/api/businesses/active' && method === 'POST') {
        const body = await readBody(req);
        const activeBusiness = configManager.setActiveBusiness(body.businessId);
        broadcast({ type: 'business_changed', activeBusinessId: activeBusiness.id });
        return sendJson(res, 200, {
          activeBusiness,
          activeBusinessId: activeBusiness.id,
          businesses: configManager.listBusinesses(),
        });
      }
      const bizMatch = pathname.match(/^\/api\/businesses\/([^/]+)$/);
      if (bizMatch && method === 'PATCH') {
        const body = await readBody(req);
        const business = configManager.updateBusiness(bizMatch[1], body);
        store.logActivity({
          level: 'info',
          category: 'business',
          businessId: business.id,
          message: `Updated Business HQ settings for "${business.name}".`,
        });
        return sendJson(res, 200, {
          business,
          businesses: configManager.listBusinesses(),
        });
      }
      if (bizMatch && method === 'DELETE') {
        const result = configManager.deleteBusiness(bizMatch[1]);
        broadcast({ type: 'business_changed', activeBusinessId: result.activeBusinessId });
        return sendJson(res, 200, result);
      }

      // ---- Config & Secrets ----
      if (pathname === '/api/config' && method === 'GET') {
        return sendJson(res, 200, configManager.getPublicConfig());
      }
      if (pathname === '/api/config' && method === 'PUT') {
        const body = await readBody(req);
        const updated = configManager.update(body);
        store.logActivity({ level: 'info', category: 'settings', message: 'Updated PilotryAI settings.' });
        return sendJson(res, 200, updated);
      }
      if (pathname === '/api/secrets' && method === 'PUT') {
        const body = await readBody(req);
        const updated = configManager.updateSecrets(body);
        store.logActivity({ level: 'info', category: 'settings', message: 'Updated saved OpenAI API key.' });
        return sendJson(res, 200, updated);
      }

      // ---- Telegram ----
      if (pathname === '/api/telegram' && method === 'GET') {
        return sendJson(res, 200, telegram.status());
      }
      if (pathname === '/api/telegram' && method === 'PUT') {
        const body = await readBody(req);
        return sendJson(res, 200, await telegram.connect(body.token, body.userId));
      }
      if (pathname === '/api/telegram' && method === 'DELETE') {
        return sendJson(res, 200, telegram.disconnect());
      }

      // ---- Providers ----
      if (pathname === '/api/providers/health' && method === 'GET') {
        const providers = await llmRouter.checkHealth();
        return sendJson(res, 200, { providers });
      }
      if (pathname === '/api/providers/test' && method === 'POST') {
        const body = await readBody(req);
        const result = await llmRouter.testProvider(body.providerId);
        return sendJson(res, 200, result);
      }

      // ---- Conversations & Chat ----
      if (pathname === '/api/conversations' && method === 'GET') {
        return sendJson(res, 200, { conversations: store.listConversations(bizFilter) });
      }
      if (pathname === '/api/conversations' && method === 'POST') {
        const body = await readBody(req);
        const targetBiz = body.businessId || configManager.getActiveBusiness().id;
        const conv = store.createConversation(body.title || 'New Chat', targetBiz);
        return sendJson(res, 201, conv);
      }
      const convMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
      if (convMatch && method === 'GET') {
        const conv = store.getConversation(convMatch[1]);
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
        return sendJson(res, 200, conv);
      }
      const makesFolder = pathname === '/api/files' && method === 'POST';
      const uploadsFile = pathname === '/api/files/content' && method === 'POST';
      if (makesFolder || uploadsFile || (['/api/files', '/api/files/content'].includes(pathname) && method === 'GET')) {
        const biz = bizFilter ? configManager.getBusiness(bizFilter) : configManager.getActiveBusiness();
        if (!biz) return sendJson(res, 404, { error: 'That business was not found.' });
        const newFolder = makesFolder ? await readBody(req) : null;
        let upload = null;
        if (uploadsFile) {
          // Requiring this type stops other websites from posting files here.
          if (req.headers['content-type'] !== 'application/octet-stream') {
            return sendJson(res, 415, { error: 'Unsupported upload type.' });
          }
          const buffer = await readUpload(req, MAX_ATTACHMENT_BYTES);
          if (!buffer) return sendJson(res, 413, { error: 'That file is over the 25 MB limit.' });
          upload = { name: url.searchParams.get('name'), buffer };
        }
        // privateDir: PilotryAI's own data holds saved keys, even if a project folder happens to contain it.
        return await handleFilesRequest({ res, pathname, params: url.searchParams, newFolder, upload, folders: biz.workspaces || [], privateDir: dataDir, sendJson });
      }
      if (pathname === '/api/attachments' && method === 'POST') {
        // Requiring this type stops other websites from posting files here.
        if (req.headers['content-type'] !== 'application/octet-stream') {
          return sendJson(res, 415, { error: 'Unsupported upload type.' });
        }
        const buffer = await readUpload(req, MAX_ATTACHMENT_BYTES);
        if (!buffer) return sendJson(res, 413, { error: 'That file is over the 25 MB limit.' });
        if (buffer.length === 0) return sendJson(res, 400, { error: 'That file is empty.' });
        return sendJson(res, 201, store.saveAttachment(url.searchParams.get('name'), buffer));
      }
      if (pathname === '/api/transcribe' && method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!contentType.startsWith('audio/') && contentType !== 'application/octet-stream') {
          return sendJson(res, 415, { error: 'Unsupported audio type.' });
        }
        const buffer = await readUpload(req, MAX_AUDIO_BYTES);
        if (!buffer) return sendJson(res, 413, { error: 'That recording is over the 15 MB limit.' });
        if (buffer.length === 0) return sendJson(res, 400, { error: 'Audio recording is empty.' });
        const apiKey = configManager.getSecrets().openaiApiKey;
        if (!apiKey) {
          return sendJson(res, 400, {
            error: 'Add your OpenAI API key in AI Brains for server transcription, or use Chrome/Edge for built-in browser dictation.',
          });
        }
        const baseUrl = String(configManager.get().providers?.openaiApi?.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
        const ext = contentType.includes('mp4') ? 'mp4' : contentType.includes('ogg') ? 'ogg' : contentType.includes('wav') ? 'wav' : 'webm';
        const result = await transcribeAudio({
          buffer,
          mimeType: contentType === 'application/octet-stream' ? 'audio/webm' : contentType,
          filename: `dictation.${ext}`,
          apiKey,
          endpoint: `${baseUrl}/audio/transcriptions`,
        });
        return sendJson(res, 200, result);
      }
      const msgMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/message$/);
      if (msgMatch && method === 'POST') {
        const body = await readBody(req);
        const ids = Array.isArray(body.attachments) ? body.attachments : [];
        if (ids.length > MAX_ATTACHMENTS) {
          return sendJson(res, 400, { error: `You can attach up to ${MAX_ATTACHMENTS} files at a time.` });
        }
        const attachments = ids.map((id) => store.getAttachment(id));
        if (attachments.includes(null)) {
          return sendJson(res, 400, { error: 'An attached file could not be found. Please attach it again.' });
        }
        const message = String(body.message || '').trim() || (attachments.length ? 'Please look at what I attached.' : '');
        if (!message) {
          return sendJson(res, 400, { error: 'Message cannot be empty.' });
        }
        const result = await agentEngine.runTurn({
          conversationId: msgMatch[1],
          businessId: body.businessId || null,
          userMessage: message,
          attachments,
          userTimezone: typeof body.timezone === 'string' ? body.timezone.slice(0, 80) : null,
          taskType: body.taskType || 'general',
          preferredProvider: body.preferredProvider || 'auto',
          source: 'user',
        });
        return sendJson(res, 200, result);
      }

      // ---- Missions ----
      if (pathname === '/api/missions' && method === 'GET') {
        return sendJson(res, 200, { missions: store.listMissions(bizFilter) });
      }
      if (pathname === '/api/missions' && method === 'POST') {
        const body = await readBody(req);
        if (!body.title) return sendJson(res, 400, { error: 'Mission title is required.' });
        const targetBiz = body.businessId || configManager.getActiveBusiness().id;
        const mission = store.addMission({ ...body, businessId: targetBiz });
        store.logActivity({
          level: 'info',
          category: 'mission',
          businessId: targetBiz,
          message: `Added mission: "${mission.title}".`,
        });
        return sendJson(res, 201, mission);
      }
      const missionMatch = pathname.match(/^\/api\/missions\/([^/]+)$/);
      if (missionMatch && method === 'PATCH') {
        const body = await readBody(req);
        const updated = store.updateMission(missionMatch[1], body);
        if (!updated) return sendJson(res, 404, { error: 'Mission not found.' });
        return sendJson(res, 200, updated);
      }
      if (missionMatch && method === 'DELETE') {
        const removed = store.deleteMission(missionMatch[1]);
        return sendJson(res, removed ? 200 : 404, { removed });
      }

      // ---- Schedule ----
      if (pathname === '/api/schedule' && method === 'GET') {
        return sendJson(res, 200, { jobs: store.listJobs(bizFilter).map((j) => presentJob(j)) });
      }
      if (pathname === '/api/schedule' && method === 'POST') {
        const body = await readBody(req);
        if (!body.name || !body.prompt) return sendJson(res, 400, { error: 'Job name and prompt are required.' });
        const targetBiz = body.businessId || configManager.getActiveBusiness().id;
        const job = store.addJob({ ...body, businessId: targetBiz });
        store.logActivity({
          level: 'info',
          category: 'schedule',
          businessId: targetBiz,
          message: `Scheduled "${job.name}" ${describeSchedule(job)}.`,
        });
        return sendJson(res, 201, presentJob(job));
      }
      const jobRunMatch = pathname.match(/^\/api\/schedule\/([^/]+)\/run$/);
      if (jobRunMatch && method === 'POST') {
        const result = await scheduler.runJobNow(jobRunMatch[1]);
        return sendJson(res, 200, result);
      }
      const jobMatch = pathname.match(/^\/api\/schedule\/([^/]+)$/);
      if (jobMatch && method === 'PATCH') {
        const job = store.editJob(jobMatch[1], await readBody(req));
        return job ? sendJson(res, 200, presentJob(job)) : sendJson(res, 404, { error: 'Scheduled job not found.' });
      }
      if (jobMatch && method === 'DELETE') {
        return sendJson(res, 200, { removed: store.deleteJob(jobMatch[1]) });
      }

      if (pathname === '/api/claude-tasks' && method === 'GET') {
        return sendJson(res, 200, store.getClaudeTasks());
      }

      // ---- Memory ----
      if (pathname === '/api/memory' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        return sendJson(res, 200, { memories: store.searchMemories(q, 100, bizFilter) });
      }
      if (pathname === '/api/memory' && method === 'POST') {
        const body = await readBody(req);
        if (!body.content) return sendJson(res, 400, { error: 'Memory content is required.' });
        const targetBiz = body.category === 'global' ? 'global' : body.businessId || configManager.getActiveBusiness().id;
        return sendJson(res, 201, store.addMemory({ ...body, businessId: targetBiz, source: 'user' }));
      }
      const memMatch = pathname.match(/^\/api\/memory\/([^/]+)$/);
      if (memMatch && method === 'DELETE') {
        return sendJson(res, 200, { removed: store.deleteMemory(memMatch[1]) });
      }

      // ---- Plugins ----
      if (pathname === '/api/plugins' && method === 'GET') {
        return sendJson(res, 200, { plugins: pluginManager.listPlugins() });
      }
      if (pathname === '/api/plugins' && method === 'POST') {
        const body = await readBody(req);
        const plugin = await pluginManager.createPlugin(body);
        store.logActivity({ level: 'info', category: 'plugin', message: `Created shared plugin "${plugin.name}".` });
        return sendJson(res, 201, plugin);
      }
      if (pathname === '/api/plugins/reload' && method === 'POST') {
        const plugins = await pluginManager.reloadAll();
        store.logActivity({ level: 'info', category: 'plugin', message: `Reloaded ${plugins.length} plugin(s).` });
        return sendJson(res, 200, { plugins });
      }

      // ---- MCP ----
      if (pathname === '/api/mcp' && method === 'GET') {
        return sendJson(res, 200, { servers: mcpManager.listServers() });
      }
      if (pathname === '/api/mcp' && method === 'POST') {
        const body = await readBody(req);
        const srv = await mcpManager.addServer(body);
        return sendJson(res, 201, srv);
      }
      const mcpReconnectMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/reconnect$/);
      if (mcpReconnectMatch && method === 'POST') {
        const srv = await mcpManager.reconnectServer(mcpReconnectMatch[1]);
        return sendJson(res, 200, srv);
      }
      const mcpMatch = pathname.match(/^\/api\/mcp\/([^/]+)$/);
      if (mcpMatch && method === 'DELETE') {
        const removed = await mcpManager.removeServer(mcpMatch[1]);
        return sendJson(res, 200, { removed });
      }

      // ---- Self-Improvement & Upgrades ----
      if (pathname === '/api/upgrades' && method === 'GET') {
        return sendJson(res, 200, await selfImproveManager.listUpgrades());
      }
      if (pathname === '/api/upgrades/reflect' && method === 'POST') {
        const result = await agentEngine.runSelfReflection();
        return sendJson(res, 200, result);
      }
      if (pathname === '/api/upgrades/rollback' && method === 'POST') {
        const body = await readBody(req);
        const result = await selfImproveManager.rollbackTo(body.commitHash);
        return sendJson(res, 200, result);
      }

      // ---- Static UI ----
      if (serveStatic(res, pathname)) return;

      sendJson(res, 404, { error: `Not found: ${pathname}` });
    } catch (err) {
      failResponse(res, () => sendJson(res, err.status || 500, { error: err.message || 'Internal server error.' }));
    }
  });

  return {
    server,
    configManager,
    store,
    llmRouter,
    mcpManager,
    pluginManager,
    selfImproveManager,
    toolRegistry,
    agentEngine,
    scheduler,
    telegram,
    async listen(port = configManager.get().port || 4789, host = configManager.get().host || '127.0.0.1') {
      const addr = await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          ready = startServices();
          resolve(server.address());
        });
      });
      // Tell the supervisor right away that this copy owns the port.
      if (options.onPortClaimed) options.onPortClaimed(addr);
      await ready;
      return addr;
    },
    async close() {
      scheduler.stop();
      telegram.stop();
      await mcpManager.shutdown();
      for (const client of sseClients) {
        try { client.end(); } catch { /* ignore */ }
      }
      sseClients.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// Direct execution entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  createHarnessServer({ onPortClaimed: () => process.send?.({ type: 'port-claimed' }) })
    .then(async (app) => {
      const cfg = app.configManager.get();
      const addr = await app.listen(cfg.port || 4789, cfg.host || '127.0.0.1');
      app.store.logActivity({
        level: 'info',
        category: 'system',
        message: `PilotryAI is online at http://${addr.address}:${addr.port}.`,
      });
      console.log(`PilotryAI listening on http://${addr.address}:${addr.port}`);
      const shutdown = async () => {
        await app.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start PilotryAI:', err);
      process.exit(1);
    });
}
