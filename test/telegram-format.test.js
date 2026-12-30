import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ConfigManager } from '../src/config.js';
import { Store } from '../src/store.js';
import { AlwaysOnScheduler } from '../src/scheduler/daemon.js';
import { buildScheduledJobMessage } from '../src/scheduler/job-message.js';
import { buildSystemPrompt } from '../src/agent/prompts.js';
import { TelegramBridge } from '../src/telegram/bridge.js';
import { prepareTelegramText, toTelegramPlainText } from '../src/telegram/format.js';
import { ToolRegistry } from '../src/agent/tools.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore Windows file locks
  }
}

const SAMPLE_ALERT = `<b>New Example email (INBOX UID 9)</b>
<b>Sender:</b> Northwind Alerts
&lt;alerts@example.com&gt;
<b>Subject:</b> Example Shop — Your listing is ready to publish [ID: 1234-5678]
<b>Received:</b> 2026-12-30 04:18 UTC
<b>Summary:</b> Claims the shop listing meets eligibility and prompts the recipient to review it in settings.
<b>Urgent:</b> No deadline stated. Sender/domain mismatch is suspicious; treat as unverified and don't use links in the email.`;

test('Telegram plain text strips HTML, Markdown, and escaped entities from the Example alert', () => {
  const plain = toTelegramPlainText(SAMPLE_ALERT);
  assert.equal(plain.includes('<b>'), false);
  assert.equal(plain.includes('</b>'), false);
  assert.equal(plain.includes('&lt;'), false);
  assert.equal(plain.includes('&gt;'), false);
  assert.match(plain, /New Example email \(INBOX UID 9\)/);
  assert.match(plain, /Northwind Alerts/);
  assert.match(plain, /<alerts@example\.com>/);
  assert.match(plain, /listing is ready to publish/);
  assert.match(plain, /2026-12-30 04:18 UTC/);
});

test('Telegram plain text keeps emails, ampersands, and comparisons that are real content', () => {
  assert.equal(toTelegramPlainText('Write to Pat <pat@example.com> if sales > costs & stock is low.'), 'Write to Pat <pat@example.com> if sales > costs & stock is low.');
  assert.equal(toTelegramPlainText('Use **bold** and `code` plus [the site](https://example.com).'), 'Use bold and code plus the site (https://example.com).');
  assert.equal(toTelegramPlainText('Price is 5 < 10 and 20 > 3'), 'Price is 5 < 10 and 20 > 3');
  assert.equal(prepareTelegramText('  hello  '), 'hello');
});

test('System prompt and telegram_send ask for short plain Telegram messages', () => {
  const prompt = buildSystemPrompt({
    config: {},
    activeBusiness: { id: 'main-business', name: 'Example Shop', mission: 'Sell example goods.', workspaces: [], notes: '' },
    tools: [],
  });
  assert.match(prompt, /short, plain, conversational text/);
  assert.match(prompt, /Never use HTML, Markdown, bold tags/);
  assert.match(prompt, /inbox UIDs/);
  assert.match(prompt, /Never send HTML, Markdown, or form-style field lists on Telegram/);
  assert.match(prompt, /telegram_send/);

  const dir = makeTempDir('sc-tg-tools-');
  try {
    const cfg = new ConfigManager(dir);
    const store = new Store(dir);
    const tools = new ToolRegistry({ configManager: cfg, store });
    const send = tools.listAll().find((t) => t.name === 'telegram_send');
    assert.match(send.description, /short plain conversational text/);
    assert.match(send.parameters.properties.text.description, /No HTML or Markdown/);
  } finally {
    cleanup(dir);
  }
});

async function withFakeTelegram(run) {
  const sent = [];
  const fake = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const method = req.url.split('/').pop();
    let result = true;
    if (method === 'getMe') result = { username: 'plain_bot' };
    if (method === 'sendMessage') {
      sent.push(body);
      if (body.parse_mode) {
        res.end(JSON.stringify({ ok: false, description: 'parse_mode should not be set' }));
        return;
      }
    }
    res.end(JSON.stringify({ ok: true, result }));
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  try {
    await run({ sent, apiBase: `http://127.0.0.1:${fake.address().port}` });
  } finally {
    fake.closeAllConnections();
    await new Promise((resolve) => fake.close(resolve));
  }
}

test('Telegram send never delivers raw markup and still accepts odd characters', async () => {
  const dir = makeTempDir('sc-tg-plain-');
  await withFakeTelegram(async ({ sent, apiBase }) => {
    const store = new Store(dir);
    const cfg = new ConfigManager(dir);
    const bridge = new TelegramBridge({
      dataDir: dir,
      store,
      configManager: cfg,
      agentEngine: { runTurn: async () => ({ reply: 'ok' }) },
      apiBase,
    });
    bridge.state = { token: '123:fake-token', ownerId: 42, botUsername: 'plain_bot' };

    const result = await bridge.sendToOwner(SAMPLE_ALERT);
    assert.equal(result.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].parse_mode, undefined);
    assert.equal(sent[0].chat_id, 42);
    assert.equal(sent[0].text.includes('<b>'), false);
    assert.equal(sent[0].text.includes('&lt;'), false);
    assert.match(sent[0].text, /<alerts@example\.com>/);

    const odd = await bridge.sendToOwner('Deal: 2 < 3 & more, from <owner@example.com>');
    assert.equal(odd.sent, true);
    assert.equal(sent[1].text, 'Deal: 2 < 3 & more, from <owner@example.com>');
    assert.equal(bridge.recentOutbound().length, 2);
  });
  cleanup(dir);
});

test('Shared Telegram history stays with the business that sent the message', async () => {
  const dir = makeTempDir('sc-tg-scope-');
  await withFakeTelegram(async ({ apiBase }) => {
    const store = new Store(dir);
    const cfg = new ConfigManager(dir);
    const other = cfg.addBusiness({ name: 'Northwind Books', mission: 'Sell example books.' });
    const bridge = new TelegramBridge({
      dataDir: dir,
      store,
      configManager: cfg,
      agentEngine: { runTurn: async () => ({ reply: 'ok' }) },
      apiBase,
    });
    bridge.state = { token: '123:fake-token', ownerId: 42, botUsername: 'plain_bot' };

    await bridge.sendToOwner('Main shop has a new order.', { businessId: 'main-business' });
    cfg.setActiveBusiness(other.id);
    await bridge.sendToOwner('Northwind Books has a new title.', { businessId: other.id });

    const mainHistory = bridge.recentOutbound('main-business').map((item) => item.text);
    const otherHistory = bridge.recentOutbound(other.id).map((item) => item.text);
    assert.deepEqual(mainHistory, ['Main shop has a new order.']);
    assert.deepEqual(otherHistory, ['Northwind Books has a new title.']);
    assert.equal(bridge.recentOutbound().map((item) => item.text).includes('Main shop has a new order.'), false);

    const tools = new ToolRegistry({ configManager: cfg, store, telegram: bridge });
    const sent = await tools.execute('telegram_send', { text: 'Job alert for the main shop.' }, { businessId: 'main-business' });
    assert.equal(sent.sent, true);
    assert.equal(bridge.recentOutbound('main-business').at(-1).text, 'Job alert for the main shop.');
    assert.equal(bridge.recentOutbound(other.id).some((item) => item.text.includes('main shop')), false);
  });
  cleanup(dir);
});

test('Scheduled jobs remember the last result, timezone, and recent Telegram alerts for that business', async () => {
  const dir = makeTempDir('sc-job-memory-');
  try {
    const cfg = new ConfigManager(dir);
    const store = new Store(dir);
    const other = cfg.addBusiness({ name: 'Northwind Books', mission: 'Sell example books.' });
    const job = store.addJob({
      name: 'Example inbox',
      prompt: 'Check the Example inbox and Telegram me about new mail.',
      schedule: { unit: 'hours', every: 1, timezone: 'America/Chicago' },
      businessId: 'main-business',
    });
    const otherJob = store.addJob({
      name: 'Books inbox',
      prompt: 'Check the Northwind inbox and Telegram me about new mail.',
      schedule: { unit: 'hours', every: 1, timezone: 'America/Denver' },
      businessId: other.id,
    });
    const turns = [];
    const history = {
      'main-business': [{ at: '2026-12-30T07:17:00.000Z', text: 'New mail from Northwind about a listing review.', businessId: 'main-business' }],
      [other.id]: [{ at: '2026-12-30T08:00:00.000Z', text: 'Northwind Books restocked a paperback.', businessId: other.id }],
    };
    const scheduler = new AlwaysOnScheduler({
      configManager: cfg,
      store,
      agentEngine: {
        busy: false,
        async runTurn(args) {
          turns.push(args);
          return { reply: 'Told the owner about the Example Shop listing email from Northwind.' };
        },
      },
      getTelegram: () => ({
        recentOutbound: (businessId) => history[businessId] || [],
      }),
    });

    await scheduler.runJobNow(job.id);
    assert.equal(turns[0].userTimezone, 'America/Chicago');
    assert.match(turns[0].userMessage, /Check the Example inbox/);
    assert.match(turns[0].userMessage, /short plain conversational text/);
    assert.match(turns[0].userMessage, /America\/Chicago/);
    assert.match(turns[0].userMessage, /already sent to the owner recently/);
    assert.match(turns[0].userMessage, /New mail from Northwind about a listing review/);
    assert.doesNotMatch(turns[0].userMessage, /Northwind Books restocked a paperback/);
    assert.match(turns[0].userMessage, /do not send another Telegram/);
    assert.equal(store.listJobs('main-business')[0].prompt, 'Check the Example inbox and Telegram me about new mail.');

    await scheduler.runJobNow(job.id);
    assert.match(turns[1].userMessage, /This job last ran at /);
    assert.match(turns[1].userMessage, /Told the owner about the Example Shop listing email from Northwind/);
    assert.equal(store.listJobs('main-business')[0].lastSummary.includes('Example Shop listing email'), true);

    await scheduler.runJobNow(otherJob.id);
    assert.equal(turns[2].userTimezone, 'America/Denver');
    assert.match(turns[2].userMessage, /Northwind Books restocked a paperback/);
    assert.doesNotMatch(turns[2].userMessage, /New mail from Northwind about a listing review/);
  } finally {
    cleanup(dir);
  }
});

test('Job notes stay quiet on the first run when nothing was reported yet', () => {
  const message = buildScheduledJobMessage({
    prompt: 'Send a morning brief.',
    lastRunAt: null,
    lastSummary: '',
    schedule: { timezone: 'America/Chicago' },
  });
  assert.match(message, /Send a morning brief/);
  assert.match(message, /America\/Chicago/);
  assert.doesNotMatch(message, /do not send another Telegram/);
});
