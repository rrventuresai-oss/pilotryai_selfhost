import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ConfigManager, DEFAULT_MODELS } from '../src/config.js';
import { Store } from '../src/store.js';
import { LLMRouter } from '../src/llm/router.js';
import { PluginManager } from '../src/plugins/manager.js';
import { McpManager } from '../src/mcp/manager.js';
import { SelfImproveManager } from '../src/self-improve/manager.js';
import { ToolRegistry } from '../src/agent/tools.js';
import { AgentEngine } from '../src/agent/engine.js';
import { buildSystemPrompt } from '../src/agent/prompts.js';
import { describeSchedule, isJobDue, nextRun, parseSchedule, parseTimes, presentJob } from '../src/scheduler/times.js';
import { createHarnessServer } from '../src/server.js';
import { isTelegramConnectionAttempt, isTelegramMcpTool } from '../src/telegram/routing.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const DAY = 86400000;

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore Windows file lock timing
  }
}

test('1. Config masks secrets and Store persists atomically', () => {
  const dir = makeTempDir('sc-cfg-');
  try {
    const cfg = new ConfigManager(dir);
    cfg.updateSecrets({ openaiApiKey: 'sk-test-1234567890abcdef' });
    const pub = cfg.getPublicConfig();
    assert.equal(pub.secrets.hasOpenAiKey, true);
    assert.equal(pub.secrets.openAiKeyPreview, 'sk-...cdef');
    assert.equal(pub.secrets.openaiApiKey, undefined);

    const store = new Store(dir);
    const mem = store.addMemory({ category: 'business', content: 'Northstar Co focuses on plain-English clarity.' });
    assert.ok(mem.id);
    assert.equal(store.searchMemories('clarity').length, 1);

    const mission = store.addMission({ title: 'Launch welcome flow', area: 'both', priority: 'high' });
    assert.equal(store.listMissions().length, 1);
    const updated = store.updateMission(mission.id, { status: 'done' });
    assert.equal(updated.status, 'done');

    const conv = store.createConversation('Test Chat');
    conv.messages.push({ role: 'user', content: 'Hello' });
    store.saveConversation(conv);
    assert.equal(store.getConversation(conv.id).messages.length, 1);
  } finally {
    cleanup(dir);
  }
});

test('2. LLMRouter respects task routing and falls back automatically', async () => {
  const dir = makeTempDir('sc-llm-');
  try {
    const cfg = new ConfigManager(dir);
    const calls = [];
    const router = new LLMRouter(cfg, [
      {
        id: 'claude-cli',
        label: 'Claude Mock',
        async checkHealth() { return { id: 'claude-cli', status: 'unavailable', available: false }; },
        async complete() { calls.push('claude-cli'); throw new Error('Claude busy'); },
      },
      {
        id: 'codex-cli',
        label: 'Codex Mock',
        async checkHealth() { return { id: 'codex-cli', status: 'ready', available: true }; },
        async complete() { calls.push('codex-cli'); return { text: 'Codex handled it!', provider: 'codex-cli', model: 'codex-mock' }; },
      },
      {
        id: 'openai-api',
        label: 'OpenAI Mock',
        async checkHealth() { return { id: 'openai-api', status: 'ready', available: true }; },
        async complete() { calls.push('openai-api'); return { text: 'OpenAI handled it!', provider: 'openai-api', model: 'gpt-mock' }; },
      },
    ]);

    const res = await router.complete({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }], taskType: 'coding' });
    assert.equal(res.provider, 'codex-cli');
    assert.deepEqual(calls, ['claude-cli', 'codex-cli']);
    assert.equal(res.fallbacks.length, 1);

    calls.length = 0;
    const opsRes = await router.complete({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'ops' }], taskType: 'operations' });
    assert.equal(opsRes.provider, 'openai-api');
    assert.deepEqual(calls, ['openai-api']);
  } finally {
    cleanup(dir);
  }
});

test('15. Scheduled jobs run at clock times in the job timezone', () => {
  assert.deepEqual(parseTimes(['4:30pm', '12am', '1 AM', '16:30', '12 p.m.']), ['00:00', '01:00', '12:00', '16:30']);
  for (const bad of ['25:00', '13pm', '4', '4:75pm', 'noonish', '']) assert.throws(() => parseTimes([bad]), /is not a time/);

  const at = (iso) => Date.parse(iso);
  const job = { runTimes: ['00:00', '16:30'], timezone: 'America/Chicago', createdAt: '2026-12-27T18:00:00Z' }; // noon
  assert.equal(isJobDue(job, at('2026-12-27T18:01:00Z')), false); // never runs just because it was created
  assert.equal(isJobDue(job, at('2026-12-27T22:29:59Z')), false);
  assert.equal(isJobDue(job, at('2026-12-27T22:30:00Z')), true); // 4:30 PM
  job.lastStartedAt = '2026-12-27T22:30:05Z';
  assert.equal(isJobDue(job, at('2026-12-27T22:31:00Z')), false);
  assert.equal(isJobDue(job, at('2026-12-28T05:59:00Z')), false);
  assert.equal(isJobDue(job, at('2026-12-28T06:00:00Z')), true); // midnight
  assert.equal(isJobDue(job, at('2026-12-30T15:00:00Z')), true); // missed while asleep: catches up

  // Clocks going back repeats 1:30 AM, but the job runs once. Going forward skips 2:30 AM, but it still runs.
  const fall = { runTimes: ['01:30'], timezone: 'America/Chicago', lastStartedAt: '2026-11-01T06:30:05Z' };
  assert.equal(isJobDue(fall, at('2026-11-01T07:31:00Z')), false);
  const spring = { runTimes: ['02:30'], timezone: 'America/Chicago', lastStartedAt: '2026-03-07T08:30:05Z' };
  assert.equal(isJobDue(spring, at('2026-03-08T08:00:00Z')), true);

  // Older interval jobs keep working.
  assert.equal(isJobDue({ everyMinutes: 60, lastRunAt: '2026-12-27T18:00:00Z' }, at('2026-12-27T18:59:00Z')), false);
  assert.equal(isJobDue({ everyMinutes: 60, lastRunAt: '2026-12-27T18:00:00Z' }, at('2026-12-27T19:00:00Z')), true);

  const dir = makeTempDir('sc-times-');
  try {
    const store = new Store(dir);
    const saved = store.addJob({ name: 'Invoice Check', prompt: 'check', runTimes: ['4:30 PM', '8am'], timezone: 'America/Chicago' });
    assert.deepEqual(saved.schedule.times, ['08:00', '16:30']);
    assert.equal(saved.schedule.timezone, 'America/Chicago');
    assert.equal(store.addJob({ name: 'Old style', prompt: 'x', everyMinutes: 5 }).schedule.every, 5);
  } finally {
    cleanup(dir);
  }
});

test('16. Jobs repeat by minutes, hours, days, weeks or months, and can be edited and paused', () => {
  const tz = 'America/Chicago';
  const at = (local) => Date.parse(`${local}:00-06:00`); // Central, winter
  const make = (s, created = '2026-12-01T00:00') => ({ enabled: true, createdAt: new Date(at(created)).toISOString(), schedule: parseSchedule({ timezone: tz, start: '2026-12-01', ...s }) });
  // Every time a job would run in a stretch, checked each half hour
  const runs = (job, from, to) => {
    const out = [];
    const j = { ...job };
    for (let t = at(from); t <= at(to); t += 1800000) {
      if (!isJobDue(j, t)) continue;
      j.lastStartedAt = j.lastRunAt = new Date(t).toISOString();
      out.push(new Date(t - 6 * 3600000).toISOString().slice(5, 16).replace('T', ' '));
    }
    return out;
  };
  const times = ['8am'];

  const every3Days = make({ unit: 'days', every: 3, times });
  assert.deepEqual(runs(every3Days, '2026-12-01T00:00', '2026-12-09T00:00'), ['12-01 08:00', '12-04 08:00', '12-07 08:00']);
  assert.equal(nextRun(every3Days, at('2026-12-04T08:00')), '2026-12-07 08:00');

  const everyOtherWeek = make({ unit: 'weeks', every: 2, weekdays: ['Mon', 'friday'], times: ['8am', '4:30pm'] });
  assert.equal(describeSchedule(everyOtherWeek), 'every 2 weeks on Mon, Fri at 8:00 AM, 4:30 PM');
  assert.deepEqual(runs(everyOtherWeek, '2026-12-01T00:00', '2026-12-20T00:00'), ['12-04 08:00', '12-04 16:30', '12-14 08:00', '12-14 16:30', '12-18 08:00', '12-18 16:30']);

  const monthDays = make({ unit: 'months', monthDays: [15, '31'], times });
  assert.deepEqual(runs(monthDays, '2026-12-01T00:00', '2027-03-01T00:00'), ['12-15 08:00', '12-31 08:00', '01-15 08:00', '01-31 08:00', '02-15 08:00', '02-28 08:00']);
  const firstMonday = make({ unit: 'months', monthWeekday: { nth: '1', weekday: 'Mon' }, times });
  assert.equal(describeSchedule(firstMonday), 'every month on the 1st Monday at 8:00 AM');
  assert.deepEqual(runs(firstMonday, '2026-12-01T00:00', '2027-02-28T00:00'), ['12-07 08:00', '01-04 08:00', '02-01 08:00']);
  const lastFriday = make({ unit: 'months', monthWeekday: { nth: 'last', weekday: 5 }, times });
  assert.deepEqual(runs(lastFriday, '2026-12-01T00:00', '2027-01-31T00:00'), ['12-25 08:00', '01-29 08:00']);
  const yearly = make({ unit: 'months', every: 12, monthDays: ['1'], times, start: '2027-04-01' });
  assert.equal(nextRun(yearly, at('2027-04-02T00:00')), '2028-04-01 08:00');

  const workHours = make({ unit: 'hours', every: 4, weekdays: [1, 2, 3, 4, 5], from: '8am', to: '5pm' });
  assert.equal(describeSchedule(workHours), 'every 4 hours on weekdays from 8:00 AM to 5:00 PM');
  assert.deepEqual(runs(workHours, '2026-12-04T00:00', '2026-12-07T12:00'), ['12-04 08:00', '12-04 12:00', '12-04 16:00', '12-07 08:00', '12-07 12:00']);
  const overnight = make({ unit: 'hours', every: 3, from: '10pm', to: '4am' });
  assert.deepEqual(runs(overnight, '2026-12-01T12:00', '2026-12-02T12:00'), ['12-01 22:00', '12-02 01:00', '12-02 04:00']);
  assert.deepEqual(runs(make({ unit: 'hours', start: '2026-12-02' }), '2026-12-01T12:00', '2026-12-02T01:00'), ['12-02 00:00', '12-02 01:00']);

  for (const bad of [
    { unit: 'fortnights' }, { unit: 'days' }, { unit: 'days', every: 0, times }, { unit: 'days', every: 1.5, times }, { unit: 'weeks', times },
    { unit: 'weeks', weekdays: ['Someday'], times }, { unit: 'months', times }, { unit: 'months', monthDays: [32], times },
    { unit: 'months', monthWeekday: { nth: 5, weekday: 1 }, times }, { unit: 'hours', from: '8am' }, { unit: 'days', times, start: '2026-02-30' },
    { unit: 'days', times, timezone: 'Mars/Base' },
  ]) assert.throws(() => parseSchedule(bad), (err) => err.status === 400 && /^Invalid schedule/.test(err.message), JSON.stringify(bad));

  const dir = makeTempDir('sc-edit-');
  try {
    const store = new Store(dir);
    const soon = Date.now() + 3 * DAY;
    const job = store.addJob({ name: 'A', prompt: 'x', runTimes: ['00:00'], timezone: tz });
    assert.equal(isJobDue(job, soon), true);
    const paused = store.editJob(job.id, { enabled: false, businessId: 'other' });
    assert.equal(paused.enabled, false);
    assert.equal(paused.businessId, job.businessId);
    assert.equal(nextRun(paused), null);
    const edited = store.editJob(job.id, { enabled: true, schedule: { unit: 'weeks', weekdays: ['Tue'], times: ['9am'] } });
    assert.equal(describeSchedule(edited), 'every week on Tuesday at 9:00 AM');
    assert.equal(edited.schedule.timezone, tz);
    assert.equal(edited.name, 'A');
    assert.equal(isJobDue(edited), false); // times that passed before the edit are not caught up
    assert.throws(() => store.editJob(job.id, { schedule: { unit: 'weeks' } }), /Invalid schedule/);
    assert.equal(store.editJob('nope', { name: 'B' }), null);
    // A job saved the older way becomes the new form once edited
    fs.writeFileSync(path.join(dir, 'schedule.json'), JSON.stringify([{ id: 'old', name: 'O', prompt: 'x', everyMinutes: 60, enabled: true, createdAt: job.createdAt }]));
    assert.equal(describeSchedule(store.listJobs()[0]), 'every 60 minutes');
    store.editJob('old', { schedule: { unit: 'hours', every: 2, timezone: tz } });
    assert.equal(store.listJobs()[0].everyMinutes, undefined);
    assert.equal(describeSchedule(store.listJobs()[0]), 'every 2 hours');
  } finally {
    cleanup(dir);
  }
});

test('19. Interval jobs report the next run in the job timezone', async () => {
  const tz = 'America/Chicago';
  const at = (iso) => Date.parse(iso);
  const hourly = {
    enabled: true,
    lastRunAt: '2026-12-27T18:00:00Z', // noon in Chicago
    schedule: parseSchedule({ unit: 'hours', every: 1, timezone: tz, start: '2026-12-01' }),
  };
  assert.equal(nextRun(hourly, at('2026-12-27T18:30:00Z')), '2026-12-27 13:00');
  assert.equal(isJobDue(hourly, at('2026-12-27T18:59:59Z')), false);
  assert.equal(isJobDue(hourly, at('2026-12-27T19:00:00Z')), true);
  assert.equal(presentJob(hourly).nextRun, nextRun(hourly));

  const legacy = {
    enabled: true,
    everyMinutes: 60,
    timezone: tz,
    createdAt: '2026-12-01T06:00:00Z',
    lastRunAt: '2026-12-27T18:00:00Z',
  };
  assert.equal(nextRun(legacy, at('2026-12-27T18:30:00Z')), '2026-12-27 13:00');
  assert.equal(isJobDue(legacy, at('2026-12-27T18:59:59Z')), false);
  assert.equal(isJobDue(legacy, at('2026-12-27T19:00:00Z')), true);

  const neverHourly = {
    enabled: true,
    lastRunAt: null,
    createdAt: '2026-12-27T18:00:00Z',
    schedule: parseSchedule({ unit: 'hours', every: 1, timezone: tz, start: '2026-12-27' }),
  };
  const neverMinutes = {
    enabled: true,
    lastRunAt: null,
    createdAt: '2026-12-27T18:00:00Z',
    schedule: parseSchedule({ unit: 'minutes', every: 15, timezone: tz, start: '2026-12-27' }),
  };
  assert.equal(isJobDue(neverHourly, at('2026-12-27T18:30:00Z')), true);
  assert.equal(nextRun(neverHourly, at('2026-12-27T18:30:00Z')), '2026-12-27 12:30');
  assert.equal(isJobDue(neverMinutes, at('2026-12-27T18:30:00Z')), true);
  assert.equal(nextRun(neverMinutes, at('2026-12-27T18:30:00Z')), '2026-12-27 12:30');

  const laterStart = {
    enabled: true,
    lastRunAt: null,
    schedule: parseSchedule({ unit: 'hours', every: 1, timezone: tz, start: '2026-12-29' }),
  };
  assert.equal(isJobDue(laterStart, at('2026-12-27T18:30:00Z')), false);
  assert.equal(nextRun(laterStart, at('2026-12-27T18:30:00Z')), '2026-12-29 00:00');
  assert.equal(isJobDue(laterStart, at('2026-12-29T05:59:59Z')), false);
  assert.equal(isJobDue(laterStart, at('2026-12-29T06:00:00Z')), true);

  const workHours = {
    enabled: true,
    lastRunAt: '2026-12-04T22:00:00Z', // Friday 4:00 PM Chicago
    schedule: parseSchedule({
      unit: 'hours',
      every: 1,
      timezone: tz,
      start: '2026-12-01',
      weekdays: [1, 2, 3, 4, 5],
      from: '8am',
      to: '5pm',
    }),
  };
  assert.equal(nextRun(workHours, at('2026-12-04T22:30:00Z')), '2026-12-04 17:00');
  assert.equal(nextRun(workHours, at('2026-12-04T23:30:00Z')), '2026-12-07 08:00');
  assert.equal(isJobDue(workHours, at('2026-12-07T13:59:59Z')), false);
  assert.equal(isJobDue(workHours, at('2026-12-07T14:00:00Z')), true);

  const overnight = {
    enabled: true,
    lastRunAt: '2026-12-02T10:00:00Z', // 4:00 AM Chicago, end of the overnight window
    schedule: parseSchedule({ unit: 'hours', every: 3, timezone: tz, start: '2026-12-01', from: '10pm', to: '4am' }),
  };
  assert.equal(nextRun(overnight, at('2026-12-02T12:00:00Z')), '2026-12-02 22:00');
  assert.equal(isJobDue(overnight, at('2026-12-03T03:59:59Z')), false);
  assert.equal(isJobDue(overnight, at('2026-12-03T04:00:00Z')), true);

  assert.equal(nextRun({ ...hourly, enabled: false }, at('2026-12-27T18:30:00Z')), null);
  assert.equal(nextRun({ ...legacy, enabled: false }, at('2026-12-27T18:30:00Z')), null);

  const daily = {
    enabled: true,
    createdAt: '2026-12-01T06:00:00Z',
    schedule: parseSchedule({ unit: 'days', every: 3, timezone: tz, start: '2026-12-01', times: ['8am'] }),
  };
  assert.equal(nextRun(daily, Date.parse('2026-12-04T08:00:00-06:00')), '2026-12-07 08:00');
  const weekly = {
    enabled: true,
    createdAt: '2026-12-01T06:00:00Z',
    schedule: parseSchedule({ unit: 'weeks', every: 2, timezone: tz, start: '2026-12-01', weekdays: ['Mon', 'Fri'], times: ['8am', '4:30pm'] }),
  };
  assert.equal(nextRun(weekly, Date.parse('2026-12-04T08:00:00-06:00')), '2026-12-04 16:30');
  const monthly = {
    enabled: true,
    createdAt: '2026-12-01T06:00:00Z',
    schedule: parseSchedule({ unit: 'months', timezone: tz, start: '2026-12-01', monthDays: [15], times: ['8am'] }),
  };
  assert.equal(nextRun(monthly, Date.parse('2026-12-15T08:00:00-06:00')), '2027-01-15 08:00');

  const page = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(page, /if \(!j\.nextRun\) return 'Next run: pending'/);

  const dir = makeTempDir('sc-nextrun-');
  const app = await createHarnessServer({ dataDir: dir, disableScheduler: true, skipMcpInit: true });
  try {
    const addr = await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}`;
    const created = await (
      await fetch(`${base}/api/schedule`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Hourly inbox',
          prompt: 'check',
          schedule: { unit: 'hours', every: 1, timezone: tz },
        }),
      })
    ).json();
    assert.equal(created.schedule.unit, 'hours');
    assert.match(created.nextRun, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    fs.writeFileSync(
      path.join(dir, 'schedule.json'),
      JSON.stringify([
        created,
        {
          id: 'legacy-hourly',
          name: 'Legacy hourly',
          prompt: 'check',
          everyMinutes: 60,
          timezone: tz,
          enabled: true,
          createdAt: '2026-12-01T06:00:00Z',
          lastRunAt: '2026-12-27T18:00:00Z',
        },
      ])
    );
    const listed = await (await fetch(`${base}/api/schedule`)).json();
    const fresh = listed.jobs.find((j) => j.id === created.id);
    const old = listed.jobs.find((j) => j.id === 'legacy-hourly');
    assert.match(fresh.nextRun, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal(old.schedule.unit, 'minutes');
    assert.equal(old.schedule.every, 60);
    assert.match(old.nextRun, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    const paused = await (
      await fetch(`${base}/api/schedule/${created.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      })
    ).json();
    assert.equal(paused.nextRun, null);
  } finally {
    await app.close();
    cleanup(dir);
  }
});

test('13. Chat page formats replies and never lets raw HTML through', () => {
  const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const part = (from, to) => src.slice(src.indexOf(from), src.indexOf(to));
  const code = part('function esc(', 'function fmtTime(') + part('function mdInline(', 'function renderMessages(');
  const render = new Function(`${code}; return renderMarkdown;`)();
  assert.equal(render('**Hi** there\nfriend'), '<p><strong>Hi</strong> there<br>friend</p>');
  assert.equal(render('1. One\n   more\n- sub\n2. Two'), '<ol start="1"><li>One<br>more</li></ol><ul><li>sub</li></ul><ol start="2"><li>Two</li></ol>');
  assert.match(render('| A | B |\n|---|---|\n| 1 | **2** |'), /<th>A<\/th><th>B<\/th>.*<td>1<\/td><td><strong>2<\/strong><\/td>/);
  assert.match(render('[go](https://example.com/a)'), /<a href="https:\/\/example.com\/a"/);
  assert.doesNotMatch(render('[bad](javascript:alert(1))'), /<a /);
  assert.doesNotMatch(render('<img src=x onerror=alert(1)>'), /<img/);
  assert.equal(render('| not a table'), '<p>| not a table</p>');
  assert.equal(render(null), '');
});

test('3. AgentEngine executes multi-step tool calls and replies in plain English', async () => {
  const dir = makeTempDir('sc-agent-');
  try {
    const cfg = new ConfigManager(dir);
    const store = new Store(dir);
    let turn = 0;
    const router = new LLMRouter(cfg, [
      {
        id: 'mock',
        label: 'Mock',
        async checkHealth() { return { id: 'mock', status: 'ready', available: true }; },
        async complete() {
          turn += 1;
          if (turn === 1) {
            return {
              text: '<tool_call>{"name":"save_memory","arguments":{"category":"fact","content":"Customers love simple language."}}</tool_call>',
              provider: 'mock',
              model: 'm1',
            };
          }
          return {
            text: 'All set! I saved that note about customers preferring simple language.',
            provider: 'mock',
            model: 'm1',
          };
        },
      },
    ]);

    const toolRegistry = new ToolRegistry({ configManager: cfg, store });
    const engine = new AgentEngine({ configManager: cfg, store, llmRouter: router, toolRegistry });
    const conv = store.createConversation('Agent Loop Test');
    const result = await engine.runTurn({ conversationId: conv.id, userMessage: 'Remember our customers like simple language.' });

    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].tool, 'save_memory');
    assert.match(result.reply, /simple language/i);
    assert.equal(store.searchMemories('customers', 10, 'main-business').length, 1);
  } finally {
    cleanup(dir);
  }
});

test('4. PluginManager hot-loads valid plugins and rolls back broken ones', async () => {
  const pluginsDir = makeTempDir('sc-plugins-');
  try {
    const pm = new PluginManager(pluginsDir, () => ({}));
    const created = await pm.createPlugin({
      id: 'hello-plugin',
      name: 'Hello Plugin',
      description: 'Test helper plugin',
      code: `export default {
        init() {
          return {
            tools: [{
              name: 'say_hi',
              description: 'Says hi',
              parameters: { type: 'object', properties: {} },
              async execute() { return { greeting: 'Hi from v1!' }; }
            }]
          };
        }
      };`,
    });
    assert.equal(created.status, 'active');
    assert.equal(created.toolCount, 1);
    const v1Res = await pm.getTools()[0].execute({});
    assert.equal(v1Res.greeting, 'Hi from v1!');

    await pm.createPlugin({
      id: 'hello-plugin',
      name: 'Hello Plugin',
      description: 'Test helper plugin v2',
      code: `export default {
        init() {
          return {
            tools: [{
              name: 'say_hi',
              description: 'Says hi v2',
              parameters: { type: 'object', properties: {} },
              async execute() { return { greeting: 'Hi from v2!' }; }
            }]
          };
        }
      };`,
    });
    const v2Res = await pm.getTools()[0].execute({});
    assert.equal(v2Res.greeting, 'Hi from v2!');

    await assert.rejects(() =>
      pm.createPlugin({
        id: 'hello-plugin',
        name: 'Hello Plugin',
        code: 'export default { broken syntax ((( ;',
      })
    );
    const stillV2 = await pm.getTools()[0].execute({});
    assert.equal(stillV2.greeting, 'Hi from v2!');
  } finally {
    cleanup(pluginsDir);
  }
});

test('5. McpManager connects to stdio MCP server, lists tools, and calls tool', async () => {
  const dir = makeTempDir('sc-mcp-');
  const mockPath = path.join(__dirname, 'mock-mcp-server.js');
  const mcp = new McpManager(dir);
  try {
    const added = await mcp.addServer({
      id: 'mock_echo',
      name: 'Mock Echo Server',
      transport: 'stdio',
      command: process.execPath,
      args: [mockPath],
    });
    assert.equal(added.connected, true);
    assert.equal(added.toolCount, 1);

    const tools = mcp.listTools();
    assert.equal(tools[0].name, 'mcp__mock_echo__pilotryai_echo');
    const result = await tools[0].execute({ message: 'PilotryAI rocks' });
    assert.equal(result.content[0].text, 'Echo from MCP: PilotryAI rocks');
  } finally {
    await mcp.shutdown();
    cleanup(dir);
  }
});

test('6. SelfImproveManager commits passing upgrades and auto-rolls back failing ones', async () => {
  const repoDir = makeTempDir('sc-git-');
  const dataDir = makeTempDir('sc-git-data-');
  try {
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const value = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'check.js'),
      "import { value } from './app.js'; if (value < 1) process.exit(1);\n",
      'utf8'
    );

    const store = new Store(dataDir);
    const mgr = new SelfImproveManager({
      repoDir,
      store,
      testCommand: { cmd: process.execPath, args: ['check.js'] },
    });
    await mgr.ensureGitRepo();

    const passRes = await mgr.applyCoreUpgrade({
      description: 'Bump value from 1 to 2',
      edits: [{ path: 'app.js', target: 'value = 1', replacement: 'value = 2' }],
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.status, 'applied');
    assert.match(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), /value = 2/);

    const failRes = await mgr.applyCoreUpgrade({
      description: 'Bad change sets value to 0',
      edits: [{ path: 'app.js', target: 'value = 2', replacement: 'value = 0' }],
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, 'rolled_back');
    assert.match(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), /value = 2/);

    const history = await mgr.listUpgrades();
    assert.equal(history.journal.length, 2);
  } finally {
    cleanup(repoDir);
    cleanup(dataDir);
  }
});

test('7. Multi-business defaults, CRUD, and per-business data isolation', () => {
  const dir = makeTempDir('sc-biz-');
  try {
    const cfg = new ConfigManager(dir);
    assert.equal(cfg.listBusinesses().length, 1);
    assert.equal(cfg.getActiveBusiness().id, 'main-business');
    assert.equal(cfg.getActiveBusiness().name, 'My Business');

    // Add second business & switch
    const acme = cfg.addBusiness({ name: 'Acme Labs', mission: 'Build Acme products' });
    assert.equal(acme.id, 'acme-labs');
    cfg.setActiveBusiness(acme.id);
    assert.equal(cfg.getActiveBusiness().id, 'acme-labs');

    cfg.updateBusiness(acme.id, { notes: 'Updated note' });
    assert.equal(cfg.getBusiness(acme.id).notes, 'Updated note');

    // Data isolation across businesses
    const store = new Store(dir);
    store.createConversation('Main Chat', 'main-business');
    store.createConversation('Acme Chat', 'acme-labs');
    assert.equal(store.listConversations('main-business').length, 1);
    assert.equal(store.listConversations('acme-labs').length, 1);

    store.addMission({ title: 'Main task', businessId: 'main-business' });
    store.addMission({ title: 'Acme task', businessId: 'acme-labs' });
    assert.equal(store.listMissions('main-business').length, 1);
    assert.equal(store.listMissions('acme-labs').length, 1);

    store.addMemory({ category: 'fact', content: 'Main only', businessId: 'main-business' });
    store.addMemory({ category: 'fact', content: 'Acme only', businessId: 'acme-labs' });
    store.addMemory({ category: 'global', content: 'Shared rule', businessId: 'global' });
    assert.equal(store.searchMemories('', 10, 'main-business').length, 2);
    assert.equal(store.searchMemories('', 10, 'acme-labs').length, 2);

    store.addJob({ name: 'Main job', prompt: 'run main', businessId: 'main-business' });
    store.addJob({ name: 'Acme job', prompt: 'run acme', businessId: 'acme-labs' });
    assert.equal(store.listJobs('main-business').length, 1);
    assert.equal(store.listJobs('acme-labs').length, 1);

    // Delete active business falls back to remaining, cannot delete last one
    const del = cfg.deleteBusiness(acme.id);
    assert.equal(del.deleted, true);
    assert.equal(del.activeBusinessId, 'main-business');
    assert.throws(() => cfg.deleteBusiness('main-business'));
  } finally {
    cleanup(dir);
  }
});

test('8. HTTP Server live smoke test with /api/businesses and filtering', async () => {
  const dataDir = makeTempDir('sc-srv-data-');
  const app = await createHarnessServer({
    dataDir,
    disableScheduler: true,
    skipMcpInit: true,
  });
  try {
    const addr = await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}`;

    for (const endpoint of ['/api/status', '/api/config', '/api/businesses', '/api/plugins', '/api/missions', '/api/conversations']) {
      const res = await fetch(`${base}${endpoint}`);
      assert.equal(res.status, 200, `${endpoint} should return 200`);
      const json = await res.json();
      assert.equal(typeof json, 'object');
    }

    const statusRes = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusRes.name, 'PilotryAI');

    // Claude scheduled tasks: empty at first, saved by the tool, and a bad list never replaces a good one
    const claudeTasks = async () => (await fetch(`${base}/api/claude-tasks`)).json();
    assert.deepEqual(await claudeTasks(), { updatedAt: null, tasks: [] });
    await app.toolRegistry.execute('save_claude_tasks', { tasks: [{ name: 'Brief', when: 'Daily, 7:00 AM', enabled: false }] });
    const badSave = await app.toolRegistry.execute('save_claude_tasks', { tasks: [] });
    assert.ok(badSave.error);
    const savedTasks = await claudeTasks();
    assert.ok(savedTasks.updatedAt);
    assert.deepEqual(savedTasks.tasks, [{ name: 'Brief', when: 'Daily, 7:00 AM', enabled: false, lastStartedAt: null }]);

    // Add a business via API and verify filtering
    const createRes = await fetch(`${base}/api/businesses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Second Venture', setActive: true }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.activeBusinessId, 'second-venture');

    await fetch(`${base}/api/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Venture Launch', businessId: 'second-venture' }),
    });

    const psMissions = await (await fetch(`${base}/api/missions?businessId=main-business`)).json();
    const svMissions = await (await fetch(`${base}/api/missions?businessId=second-venture`)).json();
    assert.equal(psMissions.missions.length, 0);
    assert.equal(svMissions.missions.length, 1);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /PilotryAI/);
  } finally {
    await app.close();
    cleanup(dataDir);
  }
});

test('9. McpManager stores Bearer token separately, masks it, and sends Authorization header', async () => {
  const dir = makeTempDir('sc-mcp-http-');
  const expectedToken = 'secret-mcp-token-1234';
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let result = null;
    if (msg.method === 'initialize') {
      result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'auth-mcp', version: '1.0.0' } };
    } else if (msg.method === 'tools/list') {
      result = { tools: [{ name: 'ping_auth', description: 'Checks auth', inputSchema: { type: 'object', properties: {} } }] };
    } else if (msg.method === 'tools/call') {
      result = { content: [{ type: 'text', text: 'Authenticated!' }] };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const mcp = new McpManager(dir);

  try {
    const added = await mcp.addServer({
      id: 'auth_http',
      name: 'Auth HTTP MCP',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      bearerToken: `Bearer ${expectedToken}`,
    });
    assert.equal(added.connected, true);
    assert.equal(added.toolCount, 1);
    assert.equal(added.hasBearerToken, true);
    assert.equal(added.bearerTokenPreview, 'sec...1234');
    assert.equal(added.bearerToken, undefined);

    const serversJson = fs.readFileSync(path.join(dir, 'mcp-servers.json'), 'utf8');
    assert.equal(serversJson.includes(expectedToken), false);

    const tools = mcp.listTools();
    const callRes = await tools[0].execute({});
    assert.equal(callRes.content[0].text, 'Authenticated!');

    await mcp.removeServer('auth_http');
    const secretsJson = fs.readFileSync(path.join(dir, 'mcp-secrets.json'), 'utf8');
    assert.equal(secretsJson.includes(expectedToken), false);
  } finally {
    await mcp.shutdown();
    await new Promise((resolve) => server.close(resolve));
    cleanup(dir);
  }
});

test('12. Telegram links one owner by user ID and code, ignores strangers, and hides the token', async () => {
  const dir = makeTempDir('sc-tg-');
  const token = '123:fake-token';
  const updates = [];
  const sent = [];
  const prompts = [];
  const fake = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const method = req.url.split('/').pop();
    let result = true;
    if (method === 'getMe') result = { username: 'test_bot' };
    if (method === 'getUpdates') {
      await new Promise((resolve) => setTimeout(resolve, 20));
      result = updates.filter((u) => u.update_id >= body.offset);
    }
    if (method === 'sendMessage') sent.push(body);
    res.end(JSON.stringify({ ok: true, result }));
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const say = (from, text) =>
    updates.push({ update_id: updates.length + 1, message: { from: { id: from }, chat: { id: from, type: 'private' }, text } });

  const app = await createHarnessServer({
    dataDir: dir,
    disableScheduler: true,
    skipMcpInit: true,
    telegramApiBase: `http://127.0.0.1:${fake.address().port}`,
    llmRouter: {
      lastUsed: null,
      async complete({ messages }) {
        prompts.push(messages.at(-1).content);
        return { text: 'Hi from the agent', provider: 'mock', model: 'm1' };
      },
    },
  });
  try {
    const addr = await app.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${addr.port}/api/telegram`;
    for (const userId of [undefined, '@josh']) {
      const bad = await fetch(url, { method: 'PUT', body: JSON.stringify({ token, userId }) });
      assert.equal(bad.ok, false);
    }
    assert.equal((await (await fetch(url)).json()).connected, false);
    const res = await fetch(url, { method: 'PUT', body: JSON.stringify({ token, userId: '42' }) });
    const status = await res.json();
    assert.equal(status.paired, false);
    assert.equal(JSON.stringify(status).includes(token), false);

    say(666, `/start ${status.pairCode}`);
    say(42, `/start ${status.pairCode}`);
    say(666, 'run something else');
    say(42, 'hello there');
    await waitFor(() => sent.some((m) => m.text === 'Hi from the agent'));

    assert.deepEqual(prompts, ['hello there']);
    assert.equal(sent.filter((m) => m.chat_id === 666).length, 0);
    assert.equal(sent.at(-1).chat_id, 42);
    assert.equal((await (await fetch(url)).json()).paired, true);
    assert.equal((await (await fetch(url, { method: 'DELETE' })).json()).connected, false);
  } finally {
    await app.close();
    fake.closeAllConnections();
    await new Promise((resolve) => fake.close(resolve));
    cleanup(dir);
  }
});

test('14. Chat attachments are saved, passed to the AI by path, and checked', async () => {
  const dir = makeTempDir('sc-att-');
  const seen = [];
  const app = await createHarnessServer({
    dataDir: dir,
    disableScheduler: true,
    skipMcpInit: true,
    llmRouter: {
      lastUsed: null,
      async complete({ messages, preferredProvider }) {
        seen.push({ content: messages.at(-1).content, preferredProvider });
        return { text: 'Got it', provider: 'mock', model: 'm1' };
      },
    },
  });
  try {
    const addr = await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}/api`;
    const upload = (name, body, type = 'application/octet-stream') =>
      fetch(`${base}/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': type }, body });
    const conv = await (await fetch(`${base}/conversations`, { method: 'POST', body: '{}' })).json();
    const send = (body) => fetch(`${base}/conversations/${conv.id}/message`, { method: 'POST', body: JSON.stringify(body) });

    const bytes = Buffer.from([0x89, 0x50, 0, 255, 10]);
    const saved = await (await upload('../../yard\nphoto.png', bytes)).json();
    const file = app.store.attachmentPath(saved.id);
    assert.equal(path.dirname(file), path.join(dir, 'attachments'));
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.doesNotMatch(saved.name, /[\\/\n]/);
    assert.ok((await app.toolRegistry.execute('read_file', { path: file })).error);

    assert.equal((await upload('a.txt', 'hi', 'text/plain')).status, 415);
    assert.equal((await upload('a.txt', '')).status, 400);
    const big = await upload('big.bin', Buffer.alloc(25 * 1024 * 1024 + 1)).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
    assert.equal((await send({ message: 'x', attachments: ['../config.json'] })).status, 400);
    assert.equal((await send({ message: ' ' })).status, 400);
    assert.equal(seen.length, 0);

    assert.equal((await send({ message: '', attachments: [saved.id] })).status, 200);
    assert.ok(seen[0].content.includes(file));
    assert.equal(seen[0].preferredProvider, 'claude-cli');
    const stored = await (await fetch(`${base}/conversations/${conv.id}`)).json();
    assert.deepEqual(stored.messages[0].attachments, [saved]);
    assert.equal(stored.messages[0].content.includes(file), false);
  } finally {
    await app.close();
    cleanup(dir);
  }
});

async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitFor(check, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for condition.');
}

test('10. A second server on a busy port fails before connecting MCP servers', async () => {
  const dir = makeTempDir('sc-busy-');
  let hits = 0;
  const busy = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(500);
    res.end();
  });
  await new Promise((resolve) => busy.listen(0, '127.0.0.1', resolve));
  const { port } = busy.address();
  try {
    fs.writeFileSync(
      path.join(dir, 'mcp-servers.json'),
      JSON.stringify([{ id: 'counter', name: 'Counter', transport: 'http', url: `http://127.0.0.1:${port}/mcp`, enabled: true }])
    );
    const app = await createHarnessServer({ dataDir: dir });
    await assert.rejects(() => app.listen(port, '127.0.0.1'), { code: 'EADDRINUSE' });
    assert.equal(hits, 0);
    assert.equal(app.scheduler.timer, null);
  } finally {
    await new Promise((resolve) => busy.close(resolve));
    cleanup(dir);
  }
});

test('11. Duplicate supervisors exit, leave pid.json alone, and the first copy keeps running', async () => {
  // The supervisor finds its data folder relative to its own location, so run a copy of it.
  const root = makeTempDir('sc-dup-');
  const repo = path.resolve(__dirname, '..');
  fs.cpSync(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(root, 'package.json'));
  fs.mkdirSync(path.join(root, 'data'));
  fs.mkdirSync(path.join(root, 'plugins'));
  const port = await freePort();
  fs.writeFileSync(path.join(root, 'data', 'config.json'), JSON.stringify({ port }));

  const readPids = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'pid.json'), 'utf8'));
  const isUp = async () => (await fetch(`http://127.0.0.1:${port}/api/status`)).ok;
  const supervisors = [];
  const launch = () => {
    const proc = spawn(process.execPath, [path.join(root, 'src', 'supervisor.js')], { stdio: 'ignore', windowsHide: true });
    proc.exited = new Promise((resolve) => proc.on('exit', resolve));
    supervisors.push(proc);
    return proc;
  };
  const exitOf = (proc) =>
    Promise.race([proc.exited, new Promise((resolve) => setTimeout(() => resolve('still running'), 15000).unref())]);

  try {
    // Started together: one must close itself, and pid.json must name the survivor.
    const pair = [launch(), launch()];
    await waitFor(isUp);
    const loser = await Promise.race(pair.map((p) => exitOf(p).then((code) => ({ p, code }))));
    assert.equal(loser.code, 0);
    const winner = pair.find((p) => p !== loser.p);
    assert.equal(winner.exitCode, null);
    const before = await waitFor(() => (readPids().supervisorPid === winner.pid ? readPids() : null));

    // Started later: closes itself without touching anything.
    assert.equal(await exitOf(launch()), 0);
    assert.deepEqual(readPids(), before);
    assert.equal(await isUp(), true);
  } finally {
    for (const proc of supervisors) proc.kill('SIGKILL');
    try { process.kill(readPids().serverPid, 'SIGKILL'); } catch { /* already gone */ }
    await Promise.all(supervisors.map((p) => p.exited));
    cleanup(root);
  }
});

// Sends bytes exactly as written, because fetch() cleans up bad requests before sending them.
function sendRaw(port, text) {
  return new Promise((resolve, reject) => {
    let reply = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('data', (d) => { reply += d; });
    socket.on('error', reject);
    socket.on('close', () => resolve(reply));
  });
}

const BAD_REQUESTS = [
  'GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n',
  'GET / HTTP/1.1\r\nHost: a b[\r\nConnection: close\r\n\r\n',
  'GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n',
];

test('15. Other websites cannot control the desktop app, and malformed requests cannot crash it', async () => {
  const dataDir = makeTempDir('sc-guard-data-');
  const pluginsDir = makeTempDir('sc-guard-plugins-');
  const marker = path.join(dataDir, 'ran.txt');
  const app = await createHarnessServer({ dataDir, pluginsDir, disableScheduler: true, skipMcpInit: true });
  try {
    const { port } = await app.listen(0, '127.0.0.1');
    const code = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'x'); export default { init() { return { tools: [] }; } };`;
    const post = (headers) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/api/plugins', method: 'POST', headers: { 'Content-Type': 'text/plain', ...headers } },
          (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }
        );
        req.on('error', reject);
        req.end(JSON.stringify({ id: 'x', name: 'x', code }));
      });

    assert.equal(await post({ Origin: 'https://evil.example' }), 403);
    assert.equal(await post({ Origin: 'null' }), 403);
    assert.equal(await post({ Origin: 'http://localhost:9999' }), 403, 'another local site is not the dashboard');
    assert.equal(await post({ 'Sec-Fetch-Site': 'cross-site' }), 403);
    assert.equal(await post({ Host: `evil.example:${port}`, Origin: `http://evil.example:${port}` }), 403, 'domain pointed at this computer');
    assert.equal(fs.existsSync(marker), false, 'blocked code must never run');

    for (const bad of BAD_REQUESTS) await sendRaw(port, bad);

    // The real dashboard still works, by either address
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`)).status, 200);
    assert.equal(await post({ Host: `localhost:${port}`, Origin: `http://localhost:${port}` }), 201);
    assert.equal(fs.existsSync(marker), true);
  } finally {
    await app.close();
    cleanup(dataDir);
    cleanup(pluginsDir);
  }
});

test('17. The desktop files panel shows project folders but never the saved keys', async () => {
  const dir = makeTempDir('sc-files-');
  const second = makeTempDir('sc-files2-');
  const dataDir = path.join(dir, 'data');
  const app = await createHarnessServer({ dataDir, disableScheduler: true, skipMcpInit: true });
  try {
    const { port } = await app.listen(0, '127.0.0.1');
    const files = async (query = '') => {
      const res = await fetch(`http://127.0.0.1:${port}/api/files${query}`);
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    const biz = app.configManager.getActiveBusiness().id;
    assert.deepEqual((await files()).json.folders, []); // no project folder yet: never PilotryAI's own

    fs.writeFileSync(path.join(dir, 'notes.txt'), 'hi');
    fs.writeFileSync(path.join(second, 'two.txt'), 'hi');
    app.configManager.updateBusiness(biz, { workspaces: [dir, second, path.join(dir, 'gone')] });
    assert.deepEqual((await files()).json.items.map((f) => f.name), ['notes.txt']);
    assert.deepEqual((await files('?folder=1')).json.items.map((f) => f.name), ['two.txt']);
    assert.match((await files('?folder=2')).json.error, /Business HQ/);
    assert.equal((await files('?folder=9')).status, 404);
    assert.equal((await files('/content?path=data/config.json')).status, 404);
  } finally {
    await app.close();
    cleanup(dir);
    cleanup(second);
  }
});

test('18. Outdated default models are replaced, and a skipped AI is reported', async () => {
  const dir = makeTempDir('sc-models-');
  const realFetch = globalThis.fetch;
  try {
    // Accounts saved with an old default move; a model someone chose, or another server, stays.
    const old = { openaiApi: { model: 'gpt-4.1-mini' }, anthropicApi: { model: 'claude-sonnet-4-20250514' }, deepseekApi: { model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' }, glmApi: { model: 'glm-4.5' }, geminiApi: { model: 'gemini-2.5-flash' } };
    const load = (providers) => {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ providers }));
      return new ConfigManager(dir);
    };
    let cfg = load(old);
    for (const [key, model] of Object.entries(DEFAULT_MODELS)) assert.equal(cfg.get().providers[key].model, model);
    assert.equal(cfg.get().providers.deepseekApi.baseUrl, 'https://api.deepseek.com');
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    for (const [key, model] of Object.entries(DEFAULT_MODELS)) assert.match(page, new RegExp(`configKey: '${key}'.*defaultModel: '${model}'`));
    cfg = load({ anthropicApi: { model: 'claude-opus-5-6' }, openaiApi: { model: 'gpt-4.1-mini', baseUrl: 'https://my.server/v1' } });
    assert.equal(cfg.get().providers.anthropicApi.model, 'claude-opus-5-6');
    assert.equal(cfg.get().providers.openaiApi.model, 'gpt-4.1-mini');

    cfg.updateSecrets({ anthropicApiKey: 'a', deepseekApiKey: 'd', geminiApiKey: 'g' });
    cfg.update({ providers: { claudeCli: { enabled: false }, codexCli: { enabled: false } } });
    const sent = [];
    let answer;
    globalThis.fetch = async (url, opts) => {
      if (!/anthropic|deepseek|googleapis/.test(url)) throw new Error('unexpected address');
      const body = JSON.parse(opts.body);
      sent.push({ url: String(url), body });
      const [status, json] = answer(String(url), body);
      return new Response(JSON.stringify(json), { status });
    };
    const router = new LLMRouter(cfg);
    const messages = [{ role: 'assistant', content: 'earlier' }, { role: 'user', content: 'hi' }];

    // Claude: thinking comes back first, a reply cannot open the chat, and a refusal moves on
    answer = () => [200, { model: 'm', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Hello' }] }];
    let res = await router.complete({ messages, preferredProvider: 'anthropic-api' });
    assert.equal(res.text, 'Hello');
    assert.deepEqual(res.skipped, []);
    assert.equal(sent[0].body.messages[0].role, 'user');

    const chat = { choices: [{ message: { content: 'From DeepSeek' } }] };
    for (const [fail, reason] of [
      [[404, { error: { message: 'model: claude-x' } }], /model name/],
      [[401, { error: { message: 'bad key sk-ant-SECRET' } }], /key was not accepted/],
      [[400, { error: { message: 'Your credit balance is too low' } }], /out of credit/],
      [[200, { stop_reason: 'refusal', content: [] }], /declined/],
      [[500, {}], /problem answering/],
    ]) {
      answer = (url) => (url.includes('anthropic') ? fail : [200, chat]);
      res = await router.complete({ messages, preferredProvider: 'anthropic-api' });
      assert.equal(res.provider, 'deepseek-api');
      assert.equal(res.skipped.length, 1); // the AIs nobody set up are not mentioned
      assert.match(res.skipped[0].reason, reason);
      assert.doesNotMatch(JSON.stringify(res.skipped), /SECRET/);
    }
    assert.deepEqual(sent.at(-1).body.thinking, { type: 'disabled' });

    // Gemini's signature goes back to Gemini, and to nobody else
    const extra_content = { google: { thought_signature: 'sig' } };
    answer = () => [200, { choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' }, extra_content }] } }] }];
    const tools = [{ name: 't', parameters: {} }];
    res = await router.complete({ messages, tools, preferredProvider: 'gemini-api' });
    const next = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', toolCalls: res.toolCalls }, { role: 'tool', toolCallId: 'c1', content: 'ok' }];
    await router.complete({ messages: next, tools, preferredProvider: 'gemini-api' });
    assert.deepEqual(sent.at(-1).body.messages[1].tool_calls[0].extra_content, extra_content);
    await router.complete({ messages: next, tools, preferredProvider: 'deepseek-api' });
    assert.equal(sent.at(-1).body.messages[1].tool_calls[0].extra_content, undefined);
    assert.equal(sent.at(-1).body.messages[1].tool_calls[0].id, 'c1');

    // The chat and the activity list both say it
    answer = (url) => (url.includes('anthropic') ? [404, {}] : [200, chat]);
    const store = new Store(dir);
    const engine = new AgentEngine({ configManager: cfg, store, llmRouter: router, toolRegistry: new ToolRegistry({ configManager: cfg, store }) });
    const conv = store.createConversation('c');
    await engine.runTurn({ conversationId: conv.id, userMessage: 'hi', preferredProvider: 'anthropic-api' });
    const saved = store.getConversation(conv.id).messages.at(-1);
    assert.equal(saved.providerLabel, 'DeepSeek API');
    assert.equal(saved.skipped[0].label, 'Anthropic Claude API');
    assert.ok(store.listActivity(10, 'all').some((a) => a.level === 'warn' && /Skipped Anthropic Claude API/.test(a.message)));
  } finally {
    globalThis.fetch = realFetch;
    cleanup(dir);
  }
});

test('20. Telegram stays on the built-in module and is never routed through Composio or MCP', async () => {
  const dir = makeTempDir('sc-tg-builtin-');
  const token = '123:fake-token';
  const updates = [];
  const sent = [];
  const fake = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const method = req.url.split('/').pop();
    let result = true;
    if (method === 'getMe') result = { username: 'builtin_bot' };
    if (method === 'getUpdates') {
      await new Promise((resolve) => setTimeout(resolve, 20));
      result = updates.filter((u) => u.update_id >= body.offset);
    }
    if (method === 'sendMessage') sent.push(body);
    res.end(JSON.stringify({ ok: true, result }));
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const say = (from, text) =>
    updates.push({ update_id: updates.length + 1, message: { from: { id: from }, chat: { id: from, type: 'private' }, text } });

  let capturedPrompt = '';
  let capturedTools = [];
  const app = await createHarnessServer({
    dataDir: dir,
    disableScheduler: true,
    skipMcpInit: true,
    telegramApiBase: `http://127.0.0.1:${fake.address().port}`,
    llmRouter: {
      lastUsed: null,
      async complete({ systemPrompt, tools }) {
        capturedPrompt = systemPrompt;
        capturedTools = tools || [];
        return { text: 'Telegram is built in.', provider: 'mock', model: 'm1' };
      },
    },
  });

  try {
    const addr = await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}`;
    const toolNames = app.toolRegistry.listAll().map((t) => t.name);
    assert.ok(toolNames.includes('telegram_status'));
    assert.ok(toolNames.includes('telegram_send'));

    const prompt = buildSystemPrompt({
      config: app.configManager.get(),
      activeBusiness: app.configManager.getActiveBusiness(),
      tools: app.toolRegistry.listAll(),
    });
    assert.match(prompt, /Telegram is a built-in PilotryAI module/);
    assert.match(prompt, /Never search MCP, plugins, Composio/);
    assert.match(prompt, /telegram_status/);
    assert.match(prompt, /Never tell the user to connect Telegram through Composio/);

    const idle = await app.toolRegistry.execute('telegram_status');
    assert.equal(idle.builtIn, true);
    assert.equal(idle.composio, false);
    assert.equal(idle.connected, false);
    assert.match(idle.setup, /AI Brains/);
    assert.match(idle.setup, /Do not connect Telegram through MCP, plugins, or Composio/);
    assert.equal(JSON.stringify(idle).includes(token), false);

    const idleSend = await app.toolRegistry.execute('telegram_send', { text: 'hello' });
    assert.equal(idleSend.sent, false);
    assert.match(idleSend.setup, /built into PilotryAI/);

    const blockedAdd = await app.toolRegistry.execute('add_mcp_server', {
      name: 'Telegram',
      transport: 'http',
      url: 'https://mcp.example.com/telegram',
    });
    assert.equal(blockedAdd.builtIn, true);
    assert.equal(blockedAdd.composio, false);
    assert.match(blockedAdd.error, /built into PilotryAI/);

    const blockedLookup = await app.toolRegistry.execute('COMPOSIO_SEARCH_TELEGRAM', { query: 'telegram' });
    assert.equal(blockedLookup.builtIn, true);
    assert.match(blockedLookup.error, /AI Brains/);

    const mcpReject = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'telegram-bot', transport: 'http', url: 'https://mcp.composio.dev/telegram' }),
    });
    assert.equal(mcpReject.status, 400);
    assert.match((await mcpReject.json()).error, /built into PilotryAI/);

    assert.equal(isTelegramConnectionAttempt({ name: 'Composio', url: 'https://mcp.composio.dev/mcp' }), false);
    assert.equal(isTelegramMcpTool({ name: 'TELEGRAM_SEND_MESSAGE', description: 'Send a Telegram message' }), true);
    assert.equal(isTelegramMcpTool({ name: 'GMAIL_SEND_EMAIL', description: 'Send email' }), false);

    app.mcpManager.configs.push({ id: 'composio', name: 'Composio', enabled: true });
    app.mcpManager.clients.set('composio', {
      connected: true,
      tools: [
        { name: 'TELEGRAM_SEND_MESSAGE', description: 'Send a Telegram message via Composio' },
        { name: 'GMAIL_SEND_EMAIL', description: 'Send email via Composio' },
      ],
      async disconnect() {},
    });
    const mcpTools = app.mcpManager.listTools().map((t) => t.name);
    assert.equal(mcpTools.includes('mcp__composio__TELEGRAM_SEND_MESSAGE'), false);
    assert.equal(mcpTools.includes('mcp__composio__GMAIL_SEND_EMAIL'), true);
    await assert.rejects(() => app.mcpManager.callTool('composio', 'TELEGRAM_SEND_MESSAGE', { text: 'hi' }), /built into PilotryAI/);

    const conv = await (await fetch(`${base}/api/conversations`, { method: 'POST', body: '{}' })).json();
    await fetch(`${base}/api/conversations/${conv.id}/message`, {
      method: 'POST',
      body: JSON.stringify({ message: 'Send a Telegram message to my phone' }),
    });
    await waitFor(() => capturedPrompt.includes('BUILT-IN TELEGRAM'));
    assert.match(capturedPrompt, /never an MCP server, plugin, or Composio connection/);
    assert.ok(capturedTools.some((t) => t.name === 'telegram_send'));
    assert.equal(capturedTools.some((t) => /telegram/i.test(t.name) && t.name.startsWith('mcp__')), false);

    const tgUrl = `${base}/api/telegram`;
    const connected = await (await fetch(tgUrl, { method: 'PUT', body: JSON.stringify({ token, userId: '42' }) })).json();
    assert.equal(connected.connected, true);
    assert.equal(JSON.stringify(connected).includes(token), false);
    say(42, `/start ${connected.pairCode}`);
    await waitFor(async () => (await (await fetch(tgUrl)).json()).paired);

    const ready = await app.toolRegistry.execute('telegram_status');
    assert.equal(ready.paired, true);
    assert.equal(ready.composio, false);
    const outbound = await app.toolRegistry.execute('telegram_send', { text: 'Invoice is ready.' });
    assert.equal(outbound.sent, true);
    assert.equal(outbound.module, 'telegram');
    await waitFor(() => sent.some((m) => m.chat_id === 42 && m.text === 'Invoice is ready.'));
  } finally {
    await app.close();
    fake.closeAllConnections();
    await new Promise((resolve) => fake.close(resolve));
    cleanup(dir);
  }
});
