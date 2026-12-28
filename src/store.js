import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_DATA_DIR, atomicWriteJson, readJsonSafe } from './config.js';
import { parseSchedule, scheduleOf } from './scheduler/times.js';

const DEFAULT_BUSINESS_ID = 'main-business';

function itemBizId(item) {
  return item?.businessId || DEFAULT_BUSINESS_ID;
}

function appendJsonl(filePath, entry) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf8');
}

function readJsonl(filePath, limit = 100) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const parsed = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      // skip malformed line
    }
  }
  if (limit && parsed.length > limit) {
    return parsed.slice(-limit);
  }
  return parsed;
}

export class Store {
  constructor(dataDir = DEFAULT_DATA_DIR, options = {}) {
    this.dataDir = dataDir;
    this.conversationsDir = path.join(dataDir, 'conversations');
    this.memoryPath = path.join(dataDir, 'memory.json');
    this.missionsPath = path.join(dataDir, 'missions.json');
    this.schedulePath = path.join(dataDir, 'schedule.json');
    this.claudeTasksPath = path.join(dataDir, 'claude-tasks.json');
    this.upgradesPath = path.join(dataDir, 'upgrades.jsonl');
    this.activityPath = path.join(dataDir, 'activity.jsonl');
    this.attachmentsDir = options.attachmentsDir || path.join(dataDir, 'attachments');
    // Cloud: each business has its own attachments folder, and nothing is shared between businesses.
    this.attachmentsDirFor = options.attachmentsDirFor || (() => this.attachmentsDir);
    this.isolated = Boolean(options.isolated);
    fs.mkdirSync(this.conversationsDir, { recursive: true });
  }

  // ---- Attachments ----
  // The id is also the file name on disk: a random prefix, then the cleaned-up original name.
  saveAttachment(name, buffer, businessId = null) {
    const cleaned = String(name || '').replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(-100).replace(/[. ]+$/, '').trim();
    const id = `${crypto.randomBytes(6).toString('hex')}-${cleaned || 'file'}`;
    fs.mkdirSync(this.attachmentsDirFor(businessId), { recursive: true });
    fs.writeFileSync(this.attachmentPath(id, businessId), buffer);
    return this.getAttachment(id, businessId);
  }

  getAttachment(id, businessId = null) {
    if (!/^[0-9a-f]{12}-[\p{L}\p{N} ._()-]+$/u.test(String(id))) return null;
    const file = this.attachmentPath(id, businessId);
    if (!fs.existsSync(file)) return null;
    return { id, name: id.slice(13), size: fs.statSync(file).size };
  }

  attachmentPath(id, businessId = null) {
    return path.join(this.attachmentsDirFor(businessId), id);
  }

  // ---- Conversations ----
  _conversationPath(id) {
    const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(this.conversationsDir, `${safeId}.json`);
  }

  createConversation(title = 'New Chat', businessId = DEFAULT_BUSINESS_ID) {
    const id = `conv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const conv = {
      id,
      businessId: businessId || DEFAULT_BUSINESS_ID,
      title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
    };
    atomicWriteJson(this._conversationPath(id), conv);
    return conv;
  }

  getConversation(id) {
    const conv = readJsonSafe(this._conversationPath(id), null);
    if (!conv) return null;
    if (!conv.businessId) conv.businessId = DEFAULT_BUSINESS_ID;
    return conv;
  }

  saveConversation(conv) {
    if (!conv.businessId) conv.businessId = DEFAULT_BUSINESS_ID;
    conv.updatedAt = new Date().toISOString();
    atomicWriteJson(this._conversationPath(conv.id), conv);
    return conv;
  }

  listConversations(businessId = null) {
    if (!fs.existsSync(this.conversationsDir)) return [];
    const files = fs.readdirSync(this.conversationsDir).filter((f) => f.endsWith('.json'));
    const list = [];
    for (const file of files) {
      const conv = readJsonSafe(path.join(this.conversationsDir, file), null);
      if (!conv) continue;
      const bId = itemBizId(conv);
      if (businessId && businessId !== 'all' && bId !== businessId) continue;
      list.push({
        id: conv.id,
        businessId: bId,
        title: conv.title,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
        messageCount: Array.isArray(conv.messages) ? conv.messages.length : 0,
      });
    }
    return list.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  // ---- Memory ----
  listMemories(businessId = null) {
    const memories = readJsonSafe(this.memoryPath, []);
    if (!businessId || businessId === 'all') return memories;
    return memories.filter((m) => {
      const bId = itemBizId(m);
      return bId === businessId || (!this.isolated && bId === 'global');
    });
  }

  addMemory({ category = 'fact', content, tags = [], source = 'agent', businessId = DEFAULT_BUSINESS_ID }) {
    const memories = readJsonSafe(this.memoryPath, []);
    const item = {
      id: `mem_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      businessId: businessId || DEFAULT_BUSINESS_ID,
      category,
      content: String(content).trim(),
      tags: Array.isArray(tags) ? tags : [],
      source,
      createdAt: new Date().toISOString(),
    };
    memories.push(item);
    atomicWriteJson(this.memoryPath, memories);
    return item;
  }

  searchMemories(query = '', limit = 15, businessId = null) {
    const memories = this.listMemories(businessId);
    if (!query || !query.trim()) {
      return memories.slice(-limit).reverse();
    }
    const q = query.toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    const scored = memories
      .map((m) => {
        const hay = `${m.category} ${m.content} ${(m.tags || []).join(' ')}`.toLowerCase();
        let score = 0;
        for (const t of terms) {
          if (hay.includes(t)) score += 1;
        }
        return { m, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (b.m.createdAt || '').localeCompare(a.m.createdAt || ''));
    return scored.slice(0, limit).map((x) => x.m);
  }

  // Memories once saved for every business become a separate copy in each one.
  splitGlobalMemories(businessIds) {
    const memories = readJsonSafe(this.memoryPath, []);
    if (!memories.some((m) => m.businessId === 'global')) return;
    const next = memories.flatMap((m) =>
      m.businessId !== 'global'
        ? [m]
        : businessIds.map((businessId) => ({
            ...m,
            id: `mem_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`,
            businessId,
            category: m.category === 'global' ? 'fact' : m.category,
          }))
    );
    atomicWriteJson(this.memoryPath, next);
  }

  deleteMemory(id) {
    const memories = readJsonSafe(this.memoryPath, []);
    const next = memories.filter((m) => m.id !== id);
    atomicWriteJson(this.memoryPath, next);
    return next.length !== memories.length;
  }

  // ---- Missions (Coding & Business Ops Tasks) ----
  listMissions(businessId = null) {
    const missions = readJsonSafe(this.missionsPath, []);
    if (!businessId || businessId === 'all') return missions;
    return missions.filter((m) => itemBizId(m) === businessId);
  }

  addMission({ title, description = '', area = 'both', priority = 'normal', status = 'open', businessId = DEFAULT_BUSINESS_ID }) {
    const missions = readJsonSafe(this.missionsPath, []);
    const mission = {
      id: `mis_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      businessId: businessId || DEFAULT_BUSINESS_ID,
      title: String(title).trim(),
      description: String(description).trim(),
      area, // 'coding' | 'operations' | 'both' | 'self-improve'
      priority, // 'low' | 'normal' | 'high'
      status, // 'open' | 'in_progress' | 'done' | 'paused'
      notes: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    missions.push(mission);
    atomicWriteJson(this.missionsPath, missions);
    return mission;
  }

  updateMission(id, patch) {
    const missions = readJsonSafe(this.missionsPath, []);
    const idx = missions.findIndex((m) => m.id === id);
    if (idx === -1) return null;
    const allowed = ['title', 'description', 'area', 'priority', 'status', 'notes', 'businessId'];
    for (const key of allowed) {
      if (patch[key] !== undefined) {
        missions[idx][key] = patch[key];
      }
    }
    missions[idx].updatedAt = new Date().toISOString();
    atomicWriteJson(this.missionsPath, missions);
    return missions[idx];
  }

  deleteMission(id) {
    const missions = readJsonSafe(this.missionsPath, []);
    const next = missions.filter((m) => m.id !== id);
    atomicWriteJson(this.missionsPath, next);
    return next.length !== missions.length;
  }

  // ---- Scheduled Jobs ----
  listJobs(businessId = null) {
    const jobs = readJsonSafe(this.schedulePath, []);
    if (!businessId || businessId === 'all') return jobs;
    return jobs.filter((j) => itemBizId(j) === businessId);
  }

  // The schedule can be the full form (see scheduler/times.js), or just runTimes for daily or everyMinutes.
  addJob({ name, prompt, schedule = null, runTimes = null, timezone = null, everyMinutes = 60, enabled = true, taskType = 'operations', businessId = DEFAULT_BUSINESS_ID }) {
    const simple = [].concat(runTimes || []).length
      ? { unit: 'days', times: runTimes }
      : { unit: 'minutes', every: Math.max(1, Math.round(Number(everyMinutes)) || 60) };
    const now = new Date().toISOString();
    const job = {
      id: `job_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      businessId: businessId || DEFAULT_BUSINESS_ID,
      name: String(name).trim(),
      prompt: String(prompt).trim(),
      schedule: parseSchedule({ timezone, ...(schedule || simple) }),
      enabled: Boolean(enabled),
      taskType,
      lastRunAt: null,
      lastStatus: null,
      lastSummary: '',
      createdAt: now,
      scheduledAt: now,
    };
    const jobs = readJsonSafe(this.schedulePath, []);
    jobs.push(job);
    atomicWriteJson(this.schedulePath, jobs);
    return job;
  }

  // Changes a person or the AI makes to a job. Times that passed before the change are not caught up.
  editJob(id, { name, prompt, schedule, enabled, taskType }) {
    const job = this.listJobs().find((j) => j.id === id);
    if (!job) return null;
    const patch = {};
    if (String(name ?? '').trim()) patch.name = String(name).trim();
    if (String(prompt ?? '').trim()) patch.prompt = String(prompt).trim();
    if (taskType) patch.taskType = String(taskType);
    if (schedule) {
      patch.schedule = parseSchedule({ timezone: scheduleOf(job).timezone, ...schedule });
      patch.runTimes = undefined;
      patch.everyMinutes = undefined;
      patch.timezone = undefined;
    }
    if (typeof enabled === 'boolean') patch.enabled = enabled;
    if (schedule || (patch.enabled && !job.enabled)) patch.scheduledAt = new Date().toISOString();
    return this.updateJob(id, patch);
  }

  updateJob(id, patch) {
    const jobs = readJsonSafe(this.schedulePath, []);
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return null;
    Object.assign(jobs[idx], patch);
    atomicWriteJson(this.schedulePath, jobs);
    return jobs[idx];
  }

  deleteJob(id) {
    const jobs = readJsonSafe(this.schedulePath, []);
    const next = jobs.filter((j) => j.id !== id);
    atomicWriteJson(this.schedulePath, next);
    return next.length !== jobs.length;
  }

  // ---- Claude Scheduled Tasks (read-only snapshot; they run in Claude, not here) ----
  getClaudeTasks() {
    return readJsonSafe(this.claudeTasksPath, { updatedAt: null, tasks: [] });
  }

  saveClaudeTasks(tasks) {
    if (!Array.isArray(tasks) || tasks.length === 0 || tasks.some((t) => !t?.name || !t?.when)) {
      throw new Error('Each Claude task needs a name and a plain-English "when".');
    }
    const snapshot = {
      updatedAt: new Date().toISOString(),
      tasks: tasks.map((t) => ({
        name: String(t.name),
        when: String(t.when),
        enabled: t.enabled !== false,
        lastStartedAt: t.lastStartedAt || null,
      })),
    };
    atomicWriteJson(this.claudeTasksPath, snapshot);
    return snapshot;
  }

  // ---- Upgrade Journal ----
  recordUpgrade(entry) {
    const record = {
      id: `upg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    appendJsonl(this.upgradesPath, record);
    return record;
  }

  listUpgrades(limit = 50) {
    return readJsonl(this.upgradesPath, limit).reverse();
  }

  // ---- Plain-English Activity Feed ----
  logActivity({ level = 'info', category = 'general', message, details = null, businessId = null }) {
    const entry = {
      id: `act_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      businessId: businessId || null,
      level,
      category,
      message,
      details,
    };
    appendJsonl(this.activityPath, entry);
    return entry;
  }

  listActivity(limit = 100, businessId = null) {
    const all = readJsonl(this.activityPath, limit * 3);
    const filtered =
      businessId && businessId !== 'all'
        ? all.filter((a) => (!a.businessId && !this.isolated) || a.businessId === businessId)
        : all;
    return filtered.slice(-limit).reverse();
  }
}
