const state = {
  activeView: 'chat',
  currentConvId: null,
  activeBusinessId: 'main-business',
  businesses: [],
  status: null,
  config: null,
  providers: [],
};

const PROVIDER_META = {
  'openai-api': { secretKey: 'openaiApiKey', configKey: 'openaiApi', placeholder: 'sk-...', defaultModel: 'gpt-6-luna', defaultBaseUrl: 'https://api.openai.com/v1', showBaseUrl: false, keyHelpUrl: 'https://platform.openai.com/api-keys', keyHelpLabel: 'Where do I get a key? Get an OpenAI key →' },
  'anthropic-api': { secretKey: 'anthropicApiKey', configKey: 'anthropicApi', placeholder: 'sk-ant-...', defaultModel: 'claude-sonnet-5-6', defaultBaseUrl: '', showBaseUrl: false, keyHelpUrl: 'https://console.anthropic.com/settings/keys', keyHelpLabel: 'Where do I get a key? Get a Claude key →' },
  'deepseek-api': { secretKey: 'deepseekApiKey', configKey: 'deepseekApi', placeholder: 'sk-...', defaultModel: 'deepseek-flash', defaultBaseUrl: 'https://api.deepseek.com', showBaseUrl: true, keyHelpUrl: 'https://platform.deepseek.com/api_keys', keyHelpLabel: 'Where do I get a key? Get a DeepSeek key →' },
  'glm-api': { secretKey: 'glmApiKey', configKey: 'glmApi', placeholder: 'Paste Zhipu / Z.AI GLM key', defaultModel: 'glm-4.7', defaultBaseUrl: 'https://api.z.ai/api/paas/v4', showBaseUrl: true, keyHelpUrl: 'https://z.ai/manage-apikey/apikey-list', keyHelpLabel: 'Where do I get a key? Get a Z.AI / GLM key →' },
  'gemini-api': { secretKey: 'geminiApiKey', configKey: 'geminiApi', placeholder: 'AIza...', defaultModel: 'gemini-3.5-flash-lite', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', showBaseUrl: true, keyHelpUrl: 'https://aistudio.google.com/apikey', keyHelpLabel: 'Where do I get a key? Get a Google Gemini key →' },
  'custom-api': { secretKey: 'customApiKey', configKey: 'customApi', placeholder: 'sk-or-... or any Bearer key', defaultModel: '', defaultBaseUrl: 'https://openrouter.ai/api/v1', showBaseUrl: true, showLabel: true, keyHelpUrl: 'https://openrouter.ai/keys', keyHelpLabel: 'Where do I get a key? Get an OpenRouter key →' },
};

const DEFAULT_PLUGIN_TEMPLATE = `export default {
  init(context) {
    return {
      tools: [
        {
          name: 'my_business_helper',
          description: 'Describe what this tool does in plain English.',
          parameters: {
            type: 'object',
            properties: {
              note: { type: 'string' },
            },
          },
          async execute(args, ctx) {
            return { message: 'Hello from my custom PilotryAI plugin!', businessId: ctx?.businessId, note: args.note || '' };
          },
        },
      ],
    };
  },
};
`;

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTime(iso) {
  if (!iso) return 'Never';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function getActiveBusiness() {
  return state.businesses.find((b) => b.id === state.activeBusinessId) || state.businesses[0] || { id: 'main-business', name: 'My Business' };
}

function renderBusinessSwitcher() {
  const sel = document.getElementById('businessSwitcher');
  if (!sel || !state.businesses.length) return;
  sel.innerHTML = state.businesses
    .map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`)
    .join('');
  sel.value = state.activeBusinessId;

  const active = getActiveBusiness();
  const mobileBizEl = document.getElementById('mobileActiveBiz');
  if (mobileBizEl) mobileBizEl.textContent = active.name || 'PilotryAI';
  document.getElementById('chatHeading').textContent = `Chat — ${active.name}`;
  document.getElementById('hqHeading').textContent = `${active.name} — Business HQ`;
  document.getElementById('jobFormHeading').textContent = `Create Recurring Job (${active.name})`;
  document.getElementById('memoryHeading').textContent = `Memory (${active.name} + Global)`;
  document.getElementById('deleteBizBtn').classList.toggle('hidden', state.businesses.length <= 1);
}

async function loadBusinesses() {
  const data = await api('/api/businesses');
  state.businesses = data.businesses || [];
  state.activeBusinessId = data.activeBusinessId || state.businesses[0]?.id || 'main-business';
  renderBusinessSwitcher();
}

async function switchBusiness(businessId) {
  const res = await api('/api/businesses/active', {
    method: 'POST',
    body: JSON.stringify({ businessId }),
  });
  state.businesses = res.businesses || state.businesses;
  state.activeBusinessId = res.activeBusinessId;
  state.currentConvId = null;
  renderBusinessSwitcher();
  openFolder('', 0);
  await Promise.all([loadStatus(), loadConversations()]);
  if (state.activeView === 'hq') await loadHq();
  if (state.activeView === 'always-on') await loadAlwaysOn();
  if (state.activeView === 'extensions') await loadExtensions();
  loadTelegram();
}

document.getElementById('businessSwitcher').addEventListener('change', (e) => {
  switchBusiness(e.target.value);
});

// ---- Mobile Navigation Drawer ----
const mobileMenuBtn = document.getElementById('mobileMenuBtn');
const sidebarCloseBtn = document.getElementById('sidebarCloseBtn');
const sidebarBackdrop = document.getElementById('sidebarBackdrop');

function openMobileSidebar() {
  document.body.classList.add('sidebar-open');
  if (mobileMenuBtn) mobileMenuBtn.setAttribute('aria-expanded', 'true');
}

function closeMobileSidebar() {
  document.body.classList.remove('sidebar-open');
  if (mobileMenuBtn) mobileMenuBtn.setAttribute('aria-expanded', 'false');
}

function toggleMobileSidebar() {
  if (document.body.classList.contains('sidebar-open')) {
    closeMobileSidebar();
  } else {
    openMobileSidebar();
  }
}

if (mobileMenuBtn) mobileMenuBtn.addEventListener('click', toggleMobileSidebar);
if (sidebarCloseBtn) sidebarCloseBtn.addEventListener('click', closeMobileSidebar);
if (sidebarBackdrop) sidebarBackdrop.addEventListener('click', closeMobileSidebar);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  closeMobileSidebar();
  const preview = document.getElementById('fileModal');
  if (!preview.classList.contains('hidden')) preview.classList.add('hidden');
  else if (filesOverlay.matches) setFilesOpen(false);
});

// ---- Navigation ----
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const view = btn.dataset.view;
    state.activeView = view;
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
    closeMobileSidebar();
    if (view === 'hq') loadHq();
    if (view === 'always-on') loadAlwaysOn();
    if (view === 'providers') loadProviders();
    if (view === 'extensions') loadExtensions();
  });
});

// ---- Status & SSE ----
async function loadStatus() {
  try {
    const scopeSelect = document.getElementById('activityScopeSelect');
    const activityBiz = scopeSelect && scopeSelect.value === 'all' ? 'all' : state.activeBusinessId;
    const st = await api(`/api/status?businessId=${encodeURIComponent(activityBiz)}`);
    state.status = st;
    if (Array.isArray(st.businesses) && st.businesses.length > 0) {
      state.businesses = st.businesses;
      if (!state.activeBusinessId) state.activeBusinessId = st.activeBusinessId;
      renderBusinessSwitcher();
    }

    const dot = document.getElementById('liveStatusDot');
    const mobileDot = document.getElementById('mobileStatusDot');
    const txt = document.getElementById('liveStatusText');
    const toggleBtn = document.getElementById('toggleAlwaysOnBtn');
    const meta = document.getElementById('sidebarMeta');

    if (st.busy) {
      dot.className = 'dot online';
      txt.textContent = 'Working on a task...';
    } else if (st.alwaysOnEnabled) {
      dot.className = 'dot online';
      txt.textContent = 'Always-On • Active';
    } else {
      dot.className = 'dot paused';
      txt.textContent = 'Paused (Manual Only)';
    }
    if (mobileDot) mobileDot.className = dot.className;
    toggleBtn.textContent = st.alwaysOnEnabled ? 'Pause Always-On' : 'Resume Always-On';
    meta.textContent = `${st.businesses?.length || 1} biz • ${st.pluginCount} plugin(s) • ${st.mcpConnectedCount} MCP • ${st.openMissionCount} open mission(s)`;
    if (state.activeView === 'always-on') renderActivity(st.activity || []);
  } catch {
    document.getElementById('liveStatusDot').className = 'dot offline';
    const mobileDot = document.getElementById('mobileStatusDot');
    if (mobileDot) mobileDot.className = 'dot offline';
    document.getElementById('liveStatusText').textContent = 'Disconnected';
  }
}

let thinkingTimerId = null;
let thinkingStartedAt = 0;

function showThinkingBubble(label = 'Thinking...') {
  const box = document.getElementById('chatMessages');
  const bar = document.getElementById('liveStepBar');
  const mobilePill = document.getElementById('mobileActivityPill');
  const sendBtn = document.getElementById('sendChatBtn');

  if (bar) {
    bar.classList.remove('hidden');
    bar.textContent = label;
  }
  if (mobilePill) {
    mobilePill.classList.remove('hidden');
    mobilePill.textContent = label.length > 20 ? 'Working…' : label;
  }
  if (sendBtn) sendBtn.textContent = 'Working...';

  if (!box) return;
  let bubble = document.getElementById('thinkingBubble');
  if (!bubble) {
    thinkingStartedAt = Date.now();
    bubble = document.createElement('div');
    bubble.id = 'thinkingBubble';
    bubble.className = 'msg assistant thinking-bubble';
    bubble.setAttribute('role', 'status');
    bubble.setAttribute('aria-live', 'polite');
    bubble.innerHTML = `<span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span class="thinking-text" id="thinkingText">${esc(label)}</span><span class="thinking-timer" id="thinkingTimer">0s</span>`;
    box.appendChild(bubble);
    clearInterval(thinkingTimerId);
    thinkingTimerId = setInterval(() => {
      const timerEl = document.getElementById('thinkingTimer');
      if (!timerEl) {
        clearInterval(thinkingTimerId);
        thinkingTimerId = null;
        return;
      }
      const secs = Math.floor((Date.now() - thinkingStartedAt) / 1000);
      timerEl.textContent = `${secs}s`;
    }, 1000);
  } else {
    const textEl = document.getElementById('thinkingText');
    if (textEl) textEl.textContent = label;
  }
  box.scrollTop = box.scrollHeight;
}

function updateThinkingBubble(label) {
  if (!label) return;
  const bar = document.getElementById('liveStepBar');
  const mobilePill = document.getElementById('mobileActivityPill');
  const textEl = document.getElementById('thinkingText');
  if (bar) {
    bar.classList.remove('hidden');
    bar.textContent = label;
  }
  if (mobilePill) {
    mobilePill.classList.remove('hidden');
    mobilePill.textContent = label.length > 20 ? 'Working…' : label;
  }
  if (textEl) {
    textEl.textContent = label;
  } else if (document.getElementById('sendChatBtn')?.disabled) {
    showThinkingBubble(label);
  }
}

function hideThinkingBubble() {
  clearInterval(thinkingTimerId);
  thinkingTimerId = null;
  const bubble = document.getElementById('thinkingBubble');
  if (bubble) bubble.remove();
  const bar = document.getElementById('liveStepBar');
  if (bar) bar.classList.add('hidden');
  const mobilePill = document.getElementById('mobileActivityPill');
  if (mobilePill) mobilePill.classList.add('hidden');
  const sendBtn = document.getElementById('sendChatBtn');
  if (sendBtn) sendBtn.textContent = 'Send';
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.onmessage = (evt) => {
    try {
      const data = JSON.parse(evt.data);
      if (data.type === 'thinking') {
        updateThinkingBubble(data.message || 'Thinking...');
      } else if (data.type === 'tool_start') {
        updateThinkingBubble(data.label || `Step ${data.step}: running "${data.tool}"...`);
      } else if (data.type === 'tool_result') {
        updateThinkingBubble(data.label || `Step ${data.step}: "${data.tool}" ${data.ok ? 'finished.' : 'had an issue.'}`);
      } else if (data.type === 'assistant_message' || data.type === 'error') {
        hideThinkingBubble();
        loadStatus();
        loadFiles();
      } else if (data.type === 'always_on' || data.type === 'heartbeat' || data.type === 'business_changed') {
        loadStatus();
      }
    } catch {
      // ignore
    }
  };
  es.onerror = () => {
    document.getElementById('liveStatusDot').className = 'dot offline';
    const mobileDot = document.getElementById('mobileStatusDot');
    if (mobileDot) mobileDot.className = 'dot offline';
    document.getElementById('liveStatusText').textContent = 'Reconnecting...';
  };
}

document.getElementById('toggleAlwaysOnBtn').addEventListener('click', async () => {
  await api('/api/always-on/toggle', { method: 'POST', body: '{}' });
  loadStatus();
});

document.getElementById('restartBtn').addEventListener('click', async () => {
  if (!confirm('Restart PilotryAI now?')) return;
  const res = await api('/api/restart', { method: 'POST', body: '{}' });
  alert(res.message);
});

// ---- Chat ----
async function loadConversations() {
  const { conversations } = await api(`/api/conversations?businessId=${encodeURIComponent(state.activeBusinessId)}`);
  const select = document.getElementById('conversationSelect');
  const active = getActiveBusiness();
  if (conversations.length === 0) {
    const conv = await api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: `${active.name} HQ Chat`, businessId: active.id }),
    });
    state.currentConvId = conv.id;
    select.innerHTML = `<option value="${esc(conv.id)}">${esc(conv.title)}</option>`;
    renderMessages([]);
    return;
  }
  select.innerHTML = conversations
    .map((c) => `<option value="${esc(c.id)}">${esc(c.title)} (${c.messageCount})</option>`)
    .join('');
  if (!state.currentConvId || !conversations.some((c) => c.id === state.currentConvId)) {
    state.currentConvId = conversations[0].id;
  }
  select.value = state.currentConvId;
  await loadConversation(state.currentConvId);
}

async function loadConversation(id) {
  const conv = await api(`/api/conversations/${id}`);
  renderMessages(conv.messages || []);
}

function mdInline(text) {
  return esc(text)
    .replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`)
    .replace(/\*\*(.+?)\*\*/g, (_, bold) => `<strong>${bold}</strong>`)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)<>]+)\)/g, (_, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
}

// Formats assistant replies. All text is escaped before any tags are added.
function renderMarkdown(text) {
  const lines = String(text || '').split(/\r?\n/);
  const isFence = (l) => /^\s*```/.test(l);
  const heading = (l) => l.match(/^#{1,6}\s+(.*)/);
  const item = (l) => l.match(/^\s*(?:[-*]|(\d+)[.)])\s+(.*)/);
  const isTable = (n) => /^\s*\|/.test(lines[n]) && /^\s*\|[\s:|-]+$/.test(lines[n + 1] || '');
  const startsBlock = (n) => isFence(lines[n]) || heading(lines[n]) || item(lines[n]) || isTable(n);
  const row = (l, tag) =>
    `<tr>${l.trim().replace(/^\||\|$/g, '').split('|').map((c) => `<${tag}>${mdInline(c.trim())}</${tag}>`).join('')}</tr>`;
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trim()) {
      i++;
    } else if (isFence(lines[i])) {
      const code = [];
      i++;
      while (i < lines.length && !isFence(lines[i])) code.push(lines[i++]);
      i++;
      out.push(`<pre>${esc(code.join('\n'))}</pre>`);
    } else if (heading(lines[i])) {
      out.push(`<p><strong>${mdInline(heading(lines[i++])[1])}</strong></p>`);
    } else if (isTable(i)) {
      const head = row(lines[i], 'th');
      const body = [];
      i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i])) body.push(row(lines[i++], 'td'));
      out.push(`<div class="md-table"><table><thead>${head}</thead><tbody>${body.join('')}</tbody></table></div>`);
    } else if (item(lines[i])) {
      const number = item(lines[i])[1];
      const items = [];
      while (i < lines.length) {
        const match = item(lines[i]);
        if (match && Boolean(match[1]) === Boolean(number)) items.push(mdInline(match[2]));
        else if (!match && /^\s+\S/.test(lines[i]) && !startsBlock(i)) items[items.length - 1] += `<br>${mdInline(lines[i].trim())}`;
        else break;
        i++;
      }
      const list = items.map((entry) => `<li>${entry}</li>`).join('');
      out.push(number ? `<ol start="${number}">${list}</ol>` : `<ul>${list}</ul>`);
    } else {
      const para = [mdInline(lines[i++])];
      while (i < lines.length && lines[i].trim() && !startsBlock(i)) para.push(mdInline(lines[i++]));
      out.push(`<p>${para.join('<br>')}</p>`);
    }
  }
  return out.join('');
}

function attachmentChips(files) {
  if (!files?.length) return '';
  return `<div class="attach-list">${files.map((f) => `<span class="attach-chip">${esc(f.name)}</span>`).join('')}</div>`;
}

// Says so when the first choice of AI failed and another one answered.
function skippedNotice(m) {
  if (!m.skipped?.length) return '';
  const list = m.skipped.map((s) => `${esc(s.label)} was skipped because ${esc(s.reason)}.`).join(' ');
  return `<div class="msg-notice">${list} ${esc(m.providerLabel || m.provider)} answered instead. <button type="button" data-open-brains>Check AI Brains</button></div>`;
}

function renderMessages(messages) {
  const box = document.getElementById('chatMessages');
  const active = getActiveBusiness();
  if (messages.length === 0) {
    box.innerHTML = `
      <div class="msg assistant">
        Hey! I'm <strong>PilotryAI</strong>, currently focused on <strong>${esc(active.name)}</strong>. Tell me what you want to build, fix, research, or automate — in plain English. Use the sidebar switcher anytime to jump between businesses.
        <div class="starter-prompts">
          <button type="button" class="starter-chip" data-starter="prefill" data-prompt="Visit https:// and give me 3 quick ways to improve it for customers.">Review my website</button>
          <button type="button" class="starter-chip" data-starter="send" data-prompt="Help me plan the top 3 priorities for this business this week and save them as missions.">Plan my top 3 priorities</button>
          <button type="button" class="starter-chip" data-starter="send" data-prompt="Set up a recurring weekly Monday morning check-in job for this business.">Set up a Monday check-in</button>
        </div>
        <div class="msg-meta">Try tapping one above, or type/dictate your own message</div>
      </div>`;
    return;
  }
  box.innerHTML = messages
    .map((m) => {
      const meta = m.provider ? `Answered via ${esc(m.provider)} (${esc(m.model || 'default')}) • ${fmtTime(m.timestamp)}` : fmtTime(m.timestamp);
      const stepsHtml =
        Array.isArray(m.steps) && m.steps.length > 0
          ? `<details><summary>Technical details (${m.steps.length} action${m.steps.length > 1 ? 's' : ''})</summary><pre>${esc(JSON.stringify(m.steps, null, 2))}</pre></details>`
          : '';
      return `<div class="msg ${m.role === 'user' ? 'user' : 'assistant'}">${m.role === 'user' ? esc(m.content) + attachmentChips(m.attachments) : `<div class="md">${renderMarkdown(m.content)}</div>${skippedNotice(m)}`}<div class="msg-meta">${meta}</div>${stepsHtml}</div>`;
    })
    .join('');
  box.scrollTop = box.scrollHeight;
}

document.getElementById('conversationSelect').addEventListener('change', (e) => {
  state.currentConvId = e.target.value;
  loadConversation(state.currentConvId);
});

document.getElementById('newChatBtn').addEventListener('click', async () => {
  const conv = await api('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'New Chat', businessId: state.activeBusinessId }),
  });
  state.currentConvId = conv.id;
  await loadConversations();
});

const chatInput = document.getElementById('chatInput');
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    document.getElementById('chatForm').requestSubmit();
  }
});

document.getElementById('chatMessages').addEventListener('click', (e) => {
  if (e.target.closest('[data-open-brains]')) {
    document.querySelector('.nav-btn[data-view="providers"]').click();
    return;
  }
  const chip = e.target.closest('.starter-chip');
  if (!chip) return;
  const prompt = chip.dataset.prompt || '';
  if (!prompt) return;
  chatInput.value = prompt;
  if (chip.dataset.starter === 'send') {
    document.getElementById('chatForm').requestSubmit();
  } else {
    chatInput.focus();
    const pos = prompt.indexOf('https://');
    if (pos !== -1) {
      chatInput.setSelectionRange(pos + 8, pos + 8);
    }
  }
});

// ---- Attachments ----
const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
let pendingFiles = []; // { name, id } where id is null until the upload finishes

function attachNote(text = '') {
  const note = document.getElementById('attachNote');
  note.textContent = text;
  note.classList.toggle('hidden', !text);
}

function renderPendingFiles() {
  document.getElementById('attachList').innerHTML = pendingFiles
    .map((f, i) => `<span class="attach-chip">${esc(f.name)}${f.id ? '' : ' (uploading...)'}<button type="button" data-index="${i}" aria-label="Remove ${esc(f.name)}">&times;</button></span>`)
    .join('');
}

function addFiles(files) {
  attachNote();
  for (const file of files) {
    if (pendingFiles.length >= MAX_FILES) {
      attachNote(`You can attach up to ${MAX_FILES} files at a time.`);
      break;
    }
    if (file.size > MAX_FILE_BYTES) {
      attachNote(`"${file.name}" is over the 25 MB limit.`);
      continue;
    }
    const entry = { name: file.name, id: null };
    pendingFiles.push(entry);
    api(`/api/attachments?name=${encodeURIComponent(file.name)}&businessId=${encodeURIComponent(state.activeBusinessId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    })
      .then((saved) => { entry.id = saved.id; loadFiles(); })
      .catch((err) => {
        pendingFiles = pendingFiles.filter((f) => f !== entry);
        attachNote(`Couldn't attach "${file.name}": ${err.message}`);
      })
      .finally(renderPendingFiles);
  }
  renderPendingFiles();
}

document.getElementById('attachBtn').addEventListener('click', () => document.getElementById('attachInput').click());
document.getElementById('attachInput').addEventListener('change', (e) => {
  addFiles([...e.target.files]);
  e.target.value = '';
});
document.getElementById('attachList').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  pendingFiles.splice(Number(btn.dataset.index), 1);
  attachNote();
  renderPendingFiles();
});
chatInput.addEventListener('paste', (e) => {
  // Text copied from Word or Excel also carries a picture of itself; paste that as text.
  if (!e.clipboardData.files.length || e.clipboardData.types.includes('text/plain')) return;
  e.preventDefault();
  addFiles([...e.clipboardData.files]);
});
const chatView = document.getElementById('view-chat');
const setDragging = (on) => document.getElementById('chatForm').classList.toggle('dragging', on);
chatView.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  setDragging(true);
});
chatView.addEventListener('dragleave', (e) => {
  if (!chatView.contains(e.relatedTarget)) setDragging(false);
});
chatView.addEventListener('drop', (e) => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  setDragging(false);
  addFiles([...e.dataTransfer.files]);
});

// ---- Files Panel ----
// On narrower screens the panel slides over the chat, so it starts closed there.
const filesOverlay = window.matchMedia('(max-width: 1200px)');
const filesAt = { folder: 0, path: '' };
let filesRequest = 0;

function filesOpen() {
  return document.body.classList.contains('files-open');
}

function setFilesOpen(open) {
  document.body.classList.toggle('files-open', open);
  document.getElementById('filesToggleBtn').setAttribute('aria-expanded', String(open));
  if (open) loadFiles();
}

function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fileUrl(filePath, preview = false) {
  const query = new URLSearchParams({ businessId: state.activeBusinessId, folder: filesAt.folder, path: filePath });
  if (preview) query.set('preview', '1');
  return `/api/files/content?${query}`;
}

function openFolder(folderPath, folder = filesAt.folder) {
  filesAt.path = folderPath;
  filesAt.folder = folder;
  filesNote();
  showNewFolder(false); // a new folder goes in the folder on screen
  return loadFiles();
}

async function loadFiles() {
  const request = ++filesRequest; // only the newest request may draw, e.g. after switching business
  if (!filesOpen()) return;
  const list = document.getElementById('filesList');
  const trail = document.getElementById('filesTrail');
  try {
    const query = new URLSearchParams({ businessId: state.activeBusinessId, folder: filesAt.folder, path: filesAt.path });
    const data = await api(`/api/files?${query}`);
    if (request !== filesRequest) return;
    const select = document.getElementById('filesFolderSelect');
    select.innerHTML = data.folders.map((name, i) => `<option value="${i}">${esc(name)}</option>`).join('');
    select.value = String(filesAt.folder);
    select.classList.toggle('hidden', data.folders.length < 2);
    document.getElementById('newFolderBtn').disabled = data.folders.length === 0;
    document.getElementById('filesUploadBtn').disabled = data.folders.length === 0;
    trail.innerHTML = data.trail.length
      ? [{ name: 'All files', path: '' }, ...data.trail]
          .map((t, i, all) => (i === all.length - 1 ? `<span>${esc(t.name)}</span>` : `<button type="button" data-folder="${esc(t.path)}">${esc(t.name)}</button> / `))
          .join('')
      : '';
    if (!data.items.length) {
      const empty = data.folders.length
        ? data.path ? 'This folder is empty.' : 'No files yet. Files PilotryAI makes for this business will show up here.'
        : 'Add a project folder in Business HQ to see its files here.';
      list.innerHTML = `<p class="files-empty">${empty}</p>`;
      return;
    }
    list.innerHTML = data.items
      .map((f) =>
        f.type === 'folder'
          ? `<div class="file-row"><button type="button" class="file-open" data-folder="${esc(f.path)}"><span class="file-name">${esc(f.name)}/</span><span class="file-meta">Folder</span></button></div>`
          : `<div class="file-row"><button type="button" class="file-open" data-file="${esc(f.path)}" data-name="${esc(f.name)}"><span class="file-name">${esc(f.name)}</span><span class="file-meta">${fileSize(f.size)} • ${fmtTime(f.modifiedAt)}</span></button><a class="btn btn-secondary btn-sm" href="${esc(fileUrl(f.path))}" download aria-label="Download ${esc(f.name)}">Download</a></div>`
      )
      .join('') + (data.total > data.items.length ? `<p class="files-empty">Showing ${data.items.length} of ${data.total} items.</p>` : '');
  } catch (err) {
    if (request !== filesRequest) return;
    trail.innerHTML = filesAt.path ? '<button type="button" data-folder="">All files</button>' : '';
    list.innerHTML = `<p class="files-empty">${esc(err.message)}</p>`;
  }
}

function filesNote(text = '') {
  const note = document.getElementById('filesNote');
  note.textContent = text;
  note.classList.toggle('hidden', !text);
}

// Uploads into the folder on screen, one file at a time. The place is fixed when the upload starts.
async function uploadToFolder(files) {
  const where = { businessId: state.activeBusinessId, folder: filesAt.folder, path: filesAt.path };
  const button = document.getElementById('filesUploadBtn');
  const problems = [];
  button.disabled = true;
  for (const [i, file] of files.entries()) {
    filesNote(`Uploading ${i + 1} of ${files.length}: ${file.name}`);
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error('it is over the 25 MB limit.');
      await api(`/api/files/content?${new URLSearchParams({ ...where, name: file.name })}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
    } catch (err) {
      problems.push(`Couldn't upload "${file.name}": ${err.message}`);
    }
  }
  button.disabled = false;
  filesNote(problems.join(' '));
  await loadFiles();
}

document.getElementById('filesUploadBtn').addEventListener('click', () => document.getElementById('filesUploadInput').click());
document.getElementById('filesUploadInput').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) uploadToFolder(files);
});
const filesPanel = document.getElementById('filesPanel');
filesPanel.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  filesPanel.classList.add('dragging');
});
filesPanel.addEventListener('dragleave', (e) => {
  if (!filesPanel.contains(e.relatedTarget)) filesPanel.classList.remove('dragging');
});
filesPanel.addEventListener('drop', (e) => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  filesPanel.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  if (files.length && !document.getElementById('filesUploadBtn').disabled) uploadToFolder(files);
});

function showNewFolder(open) {
  document.getElementById('newFolderForm').classList.toggle('hidden', !open);
  document.getElementById('newFolderBtn').setAttribute('aria-expanded', String(open));
  document.getElementById('newFolderError').hidden = true;
  const input = document.getElementById('newFolderName');
  input.value = '';
  if (open) input.focus();
}

document.getElementById('newFolderBtn').addEventListener('click', () => {
  showNewFolder(document.getElementById('newFolderForm').classList.contains('hidden'));
});
document.getElementById('newFolderCancelBtn').addEventListener('click', () => showNewFolder(false));
document.getElementById('newFolderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = e.target.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    const query = new URLSearchParams({ businessId: state.activeBusinessId, folder: filesAt.folder, path: filesAt.path });
    await api(`/api/files?${query}`, { method: 'POST', body: JSON.stringify({ name: document.getElementById('newFolderName').value }) });
    showNewFolder(false);
    await loadFiles();
  } catch (err) {
    const error = document.getElementById('newFolderError');
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

let previewRequest = 0;
async function previewFile(filePath, name) {
  const request = ++previewRequest;
  const body = document.getElementById('fileModalBody');
  const url = fileUrl(filePath, true);
  document.getElementById('fileModalTitle').textContent = name;
  document.getElementById('fileModalDownload').href = fileUrl(filePath);
  document.getElementById('fileModal').classList.remove('hidden');
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(name)) {
    body.innerHTML = `<img src="${esc(url)}" alt="${esc(name)}" />`;
    return;
  }
  if (/\.pdf$/i.test(name)) {
    body.innerHTML = `<p><a href="${esc(url)}" target="_blank" rel="noopener">Open this PDF in a new tab</a></p>`;
    return;
  }
  body.textContent = 'Loading...';
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'This file could not be opened.');
    const text = await res.text();
    if (request !== previewRequest) return;
    if (/\.(md|markdown)$/i.test(name)) {
      body.innerHTML = `<div class="msg-preview"><div class="md">${renderMarkdown(text)}</div></div>`;
    } else {
      body.innerHTML = '<pre></pre>';
      body.firstChild.textContent = text;
    }
  } catch (err) {
    if (request === previewRequest) body.textContent = err.message;
  }
}

document.getElementById('filesToggleBtn').addEventListener('click', () => {
  const open = !filesOpen();
  if (!filesOverlay.matches) localStorage.setItem('filesPanel', open ? 'open' : 'closed');
  setFilesOpen(open);
});
document.getElementById('filesCloseBtn').addEventListener('click', () => {
  if (!filesOverlay.matches) localStorage.setItem('filesPanel', 'closed');
  setFilesOpen(false);
  document.getElementById('filesToggleBtn').focus();
});
document.getElementById('filesBackdrop').addEventListener('click', () => setFilesOpen(false));
filesOverlay.addEventListener('change', () => {
  setFilesOpen(!filesOverlay.matches && localStorage.getItem('filesPanel') !== 'closed');
});
document.getElementById('filesRefreshBtn').addEventListener('click', loadFiles);
document.getElementById('filesFolderSelect').addEventListener('change', (e) => openFolder('', Number(e.target.value)));
document.getElementById('filesPanel').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-folder], button[data-file]');
  if (!btn) return;
  if (btn.dataset.file !== undefined) previewFile(btn.dataset.file, btn.dataset.name);
  else openFolder(btn.dataset.folder);
});

// ---- Voice Dictation (Web Speech API primary, MediaRecorder -> /api/transcribe fallback) ----
const dictateBtn = document.getElementById('dictateBtn');
const dictateLabel = document.getElementById('dictateLabel');
const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition || null;
let speechRec = null;
let mediaRecorder = null;
let mediaStream = null;
let recordedChunks = [];
let dictationActive = false;
let dictationPrefix = '';

function setDictationUi(mode) {
  if (!dictateBtn || !dictateLabel) return;
  dictateBtn.classList.toggle('recording', mode === 'recording');
  dictateBtn.classList.toggle('transcribing', mode === 'transcribing');
  dictateBtn.setAttribute('aria-pressed', mode === 'recording' ? 'true' : 'false');
  dictateBtn.disabled = mode === 'transcribing';
  if (mode === 'recording') {
    dictateLabel.textContent = 'Listening… (Stop)';
  } else if (mode === 'transcribing') {
    dictateLabel.textContent = 'Transcribing…';
  } else {
    dictateLabel.textContent = 'Dictate';
  }
}

function stopDictation() {
  if (speechRec) {
    try { speechRec.stop(); } catch { /* ignore */ }
    speechRec = null;
  }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    try { mediaRecorder.stop(); } catch { /* ignore */ }
  }
  dictationActive = false;
  if (!mediaRecorder || mediaRecorder.state === 'inactive') {
    setDictationUi('idle');
  }
}

function startWebSpeechDictation() {
  dictationPrefix = chatInput.value.trim();
  const rec = new SpeechRecognitionCtor();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || 'en-US';
  let finalTranscript = '';

  rec.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const piece = event.results[i][0]?.transcript || '';
      if (event.results[i].isFinal) {
        finalTranscript += piece;
      } else {
        interim += piece;
      }
    }
    const combined = [dictationPrefix, `${finalTranscript}${interim}`.trim()].filter(Boolean).join(' ');
    chatInput.value = combined;
    chatInput.scrollTop = chatInput.scrollHeight;
  };

  rec.onerror = (event) => {
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      attachNote('Microphone access was blocked. Allow mic permission in your browser to dictate.');
    } else if (event.error !== 'aborted' && event.error !== 'no-speech') {
      attachNote(`Dictation error: ${event.error}`);
    }
    speechRec = null;
    dictationActive = false;
    setDictationUi('idle');
  };

  rec.onend = () => {
    speechRec = null;
    dictationActive = false;
    setDictationUi('idle');
  };

  speechRec = rec;
  dictationActive = true;
  setDictationUi('recording');
  rec.start();
}

async function startRecorderDictation() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    attachNote('Voice dictation is not supported in this browser. Try Chrome or Edge.');
    return;
  }
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recordedChunks = [];
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/mp4')
        ? 'audio/mp4'
        : '';
    mediaRecorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);

    mediaRecorder.ondataavailable = (evt) => {
      if (evt.data && evt.data.size > 0) recordedChunks.push(evt.data);
    };

    mediaRecorder.onstop = async () => {
      const tracks = mediaStream ? mediaStream.getTracks() : [];
      tracks.forEach((t) => t.stop());
      mediaStream = null;
      const blobType = (mediaRecorder?.mimeType || 'audio/webm').split(';')[0];
      const blob = new Blob(recordedChunks, { type: blobType });
      recordedChunks = [];
      mediaRecorder = null;
      dictationActive = false;

      if (blob.size === 0) {
        setDictationUi('idle');
        return;
      }

      setDictationUi('transcribing');
      try {
        const res = await fetch('/api/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': blobType },
          body: blob,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not transcribe audio.');
        if (data.text) {
          const prefix = chatInput.value.trim();
          chatInput.value = [prefix, data.text.trim()].filter(Boolean).join(' ');
          chatInput.focus();
        }
      } catch (err) {
        attachNote(err.message);
      } finally {
        setDictationUi('idle');
      }
    };

    dictationActive = true;
    setDictationUi('recording');
    mediaRecorder.start();
  } catch (err) {
    attachNote(`Could not access microphone: ${err.message}`);
    setDictationUi('idle');
  }
}

if (dictateBtn) {
  dictateBtn.addEventListener('click', () => {
    attachNote();
    if (dictationActive) {
      stopDictation();
    } else if (SpeechRecognitionCtor) {
      startWebSpeechDictation();
    } else {
      startRecorderDictation();
    }
  });
}

document.getElementById('chatForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (dictationActive) stopDictation();
  const text = chatInput.value.trim();
  if (!text && !pendingFiles.length) return;
  if (pendingFiles.some((f) => !f.id)) {
    attachNote('Still uploading. Try sending again in a moment.');
    return;
  }
  const files = pendingFiles;
  pendingFiles = [];
  attachNote();
  renderPendingFiles();
  if (!state.currentConvId) await loadConversations();

  const sendBtn = document.getElementById('sendChatBtn');
  const box = document.getElementById('chatMessages');
  chatInput.value = '';
  sendBtn.disabled = true;

  box.insertAdjacentHTML('beforeend', `<div class="msg user">${esc(text)}${attachmentChips(files)}<div class="msg-meta">Just now</div></div>`);
  showThinkingBubble('Thinking...');
  box.scrollTop = box.scrollHeight;

  try {
    await api(`/api/conversations/${state.currentConvId}/message`, {
      method: 'POST',
      body: JSON.stringify({
        message: text,
        attachments: files.map((f) => f.id),
        businessId: state.activeBusinessId,
        timezone: browserTimezone(),
        preferredProvider: document.getElementById('providerSelect').value,
        taskType: document.getElementById('taskTypeSelect').value,
      }),
    });
    hideThinkingBubble();
    await loadConversations();
  } catch (err) {
    hideThinkingBubble();
    box.insertAdjacentHTML(
      'beforeend',
      `<div class="msg assistant">Sorry — I couldn't complete that right now: ${esc(err.message)}</div>`
    );
    box.scrollTop = box.scrollHeight;
  } finally {
    sendBtn.disabled = false;
    hideThinkingBubble();
    loadStatus();
  }
});

// ---- Business HQ View ----
async function loadHq() {
  await loadBusinesses();
  const active = getActiveBusiness();
  const { missions } = await api(`/api/missions?businessId=${encodeURIComponent(active.id)}`);
  document.getElementById('hqName').value = active.name || '';
  document.getElementById('hqMission').value = active.mission || '';
  document.getElementById('hqWorkspaces').value = (active.workspaces || []).join('\n');
  document.getElementById('hqNotes').value = active.notes || '';

  const list = document.getElementById('missionsList');
  if (!missions.length) {
    list.innerHTML = `<div class="hint-box">No missions added yet for ${esc(active.name)}.</div>`;
    return;
  }
  list.innerHTML = missions
    .map(
      (m) => `
      <div class="item-card">
        <div>
          <div class="item-title">${esc(m.title)}
            <span class="badge ${m.status === 'done' ? 'badge-ok' : m.priority === 'high' ? 'badge-warn' : 'badge-info'}">${esc(m.status)}</span>
          </div>
          <div class="item-sub">${esc(m.description || '')} • ${esc(m.area)} • priority: ${esc(m.priority)}</div>
        </div>
        <div class="item-actions">
          ${m.status !== 'done' ? `<button class="btn btn-secondary btn-sm" onclick="markMissionDone('${esc(m.id)}')">Done</button>` : ''}
          <button class="btn btn-danger btn-sm" onclick="deleteMission('${esc(m.id)}')">Delete</button>
        </div>
      </div>`
    )
    .join('');
}

window.markMissionDone = async (id) => {
  await api(`/api/missions/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'done' }) });
  loadHq();
  loadStatus();
};

window.deleteMission = async (id) => {
  await api(`/api/missions/${id}`, { method: 'DELETE' });
  loadHq();
  loadStatus();
};

document.getElementById('hqForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const workspaces = document
    .getElementById('hqWorkspaces')
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const res = await api(`/api/businesses/${encodeURIComponent(state.activeBusinessId)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      name: document.getElementById('hqName').value.trim(),
      mission: document.getElementById('hqMission').value.trim(),
      workspaces,
      notes: document.getElementById('hqNotes').value.trim(),
    }),
  });
  state.businesses = res.businesses || state.businesses;
  renderBusinessSwitcher();
  document.getElementById('hqSaveMsg').textContent = 'Saved!';
  setTimeout(() => (document.getElementById('hqSaveMsg').textContent = ''), 2500);
});

document.getElementById('deleteBizBtn').addEventListener('click', async () => {
  const active = getActiveBusiness();
  if (!confirm(`Remove "${active.name}" from PilotryAI? (Your files on disk will NOT be touched.)`)) return;
  const res = await api(`/api/businesses/${encodeURIComponent(active.id)}`, { method: 'DELETE' });
  state.businesses = res.businesses;
  state.activeBusinessId = res.activeBusinessId;
  state.currentConvId = null;
  renderBusinessSwitcher();
  await Promise.all([loadStatus(), loadConversations(), loadHq()]);
});

document.getElementById('missionForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/api/missions', {
    method: 'POST',
    body: JSON.stringify({
      businessId: state.activeBusinessId,
      title: document.getElementById('missionTitle').value.trim(),
      description: document.getElementById('missionDesc').value.trim(),
      area: document.getElementById('missionArea').value,
      priority: document.getElementById('missionPriority').value,
    }),
  });
  e.target.reset();
  loadHq();
  loadStatus();
});

// ---- Always-On & Schedule ----
function renderActivity(items) {
  const el = document.getElementById('activityList');
  if (!items.length) {
    el.innerHTML = '<div class="hint-box">No activity recorded yet.</div>';
    return;
  }
  el.innerHTML = items
    .map(
      (a) => `
      <div class="item-card">
        <div>
          <div class="item-title">${esc(a.message)}
            <span class="badge ${a.level === 'error' ? 'badge-err' : a.level === 'warn' ? 'badge-warn' : 'badge-info'}">${esc(a.category)}</span>
          </div>
          <div class="item-sub">${fmtTime(a.timestamp)}</div>
        </div>
      </div>`
    )
    .join('');
}

async function loadClaudeTasks() {
  const meta = document.getElementById('claudeTasksMeta');
  const el = document.getElementById('claudeTasksList');
  try {
    const { updatedAt, tasks } = await api('/api/claude-tasks');
    meta.textContent = updatedAt
      ? `These run in Claude, not here. Saved copy from ${fmtTime(updatedAt)}. To update it, ask in chat: "refresh my Claude tasks list".`
      : 'No list saved yet. Ask in chat: "refresh my Claude tasks list".';
    el.innerHTML = [...tasks]
      .sort((a, b) => Number(b.enabled) - Number(a.enabled))
      .map(
        (t) => `
      <div class="item-card">
        <div>
          <div class="item-title">${esc(t.name)}
            <span class="badge ${t.enabled ? 'badge-ok' : 'badge-warn'}">${t.enabled ? 'on' : 'off'}</span>
          </div>
          <div class="item-sub">${esc(t.when)}</div>
          <div class="item-sub">Last started: ${esc(fmtTime(t.lastStartedAt))}</div>
        </div>
      </div>`
      )
      .join('');
  } catch {
    meta.textContent = 'Could not load this list. Click Restart Agent, then refresh the page.';
    el.innerHTML = '';
  }
}

function browserTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; }
}

function jobWhen(j) {
  const zone = j.schedule.timezone;
  const when = j.when[0].toUpperCase() + j.when.slice(1);
  return zone !== browserTimezone() ? `${when} (${zone})` : when;
}

function jobNextRun(j) {
  if (!j.enabled) return 'Paused';
  if (!j.nextRun) return 'Next run: pending';
  // Already in the job's own timezone, so show it as written.
  const label = new Date(`${j.nextRun.replace(' ', 'T')}:00Z`).toLocaleString([], {
    timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  return `Next run: ${label}`;
}

// ---- Scheduled job form (also used to edit) ----
const jobEl = (id) => document.getElementById(id);
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
let shownJobs = [];
let editingJobId = null;

const chip = (value, label) => `<label><input type="checkbox" value="${value}" /><span>${label}</span></label>`;
jobEl('jobWeekdays').innerHTML = WEEKDAYS.map((d, i) => chip(i, d)).join('');
jobEl('jobMonthDays').innerHTML = Array.from({ length: 31 }, (_, i) => chip(i + 1, i + 1)).join('') + chip('last', 'Last day');
jobEl('jobNthDay').innerHTML = WEEKDAYS.map((d, i) => `<option value="${i}">${d}</option>`).join('');

const checkedChips = (id) => [...document.querySelectorAll(`#${id} input:checked`)].map((c) => c.value);
function setChips(id, values) {
  document.querySelectorAll(`#${id} input`).forEach((c) => { c.checked = values.map(String).includes(c.value); });
}

function addJobTimeRow(value) {
  const list = jobEl('jobTimes');
  const row = document.createElement('div');
  row.className = 'time-row';
  row.innerHTML = `<input type="time" aria-label="Run time" value="${esc(value)}" />`;
  if (list.children.length) {
    row.insertAdjacentHTML('beforeend', '<button type="button" class="btn btn-secondary btn-sm" aria-label="Remove this time">✕</button>');
    row.querySelector('button').addEventListener('click', () => row.remove());
  }
  list.appendChild(row);
}

// Shows only the choices that fit how the job repeats.
function syncJobForm() {
  const unit = jobEl('jobUnit').value;
  const interval = unit === 'minutes' || unit === 'hours';
  const byWeekday = jobEl('jobMonthMode').value === 'weekday';
  jobEl('jobWeekdayField').hidden = unit === 'days' || unit === 'months';
  jobEl('jobMonthField').hidden = unit !== 'months';
  jobEl('jobMonthDays').hidden = byWeekday;
  jobEl('jobMonthWeekday').hidden = !byWeekday;
  jobEl('jobTimesField').hidden = interval;
  jobEl('jobHoursField').hidden = !interval;
  jobEl('jobHoursRow').hidden = !jobEl('jobLimitHours').checked;
}

function fillJobForm(job) {
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const s = job?.schedule || { unit: 'days', every: 1, start: today };
  editingJobId = job?.id || null;
  jobEl('jobName').value = job?.name || '';
  jobEl('jobPrompt').value = job?.prompt || '';
  jobEl('jobTaskType').value = job?.taskType || 'operations';
  jobEl('jobEvery').value = s.every;
  jobEl('jobUnit').value = s.unit;
  jobEl('jobStart').value = s.start;
  const interval = s.unit === 'minutes' || s.unit === 'hours';
  setChips('jobWeekdays', s.weekdays || (interval ? [0, 1, 2, 3, 4, 5, 6] : [d.getDay()]));
  setChips('jobMonthDays', s.monthDays || [d.getDate()]);
  jobEl('jobMonthMode').value = s.monthWeekday ? 'weekday' : 'days';
  jobEl('jobNth').value = s.monthWeekday?.nth || '1';
  jobEl('jobNthDay').value = s.monthWeekday?.weekday ?? 1;
  jobEl('jobTimes').innerHTML = '';
  (s.times || ['08:00']).forEach(addJobTimeRow);
  jobEl('jobLimitHours').checked = Boolean(s.from);
  jobEl('jobFrom').value = s.from || '08:00';
  jobEl('jobTo').value = s.to || '17:00';
  jobEl('jobSubmitBtn').textContent = job ? 'Save Changes' : 'Add Scheduled Job';
  jobEl('jobCancelBtn').hidden = !job;
  jobEl('jobError').hidden = true;
  syncJobForm();
}

function readJobSchedule() {
  const unit = jobEl('jobUnit').value;
  const schedule = { unit, every: Number(jobEl('jobEvery').value), start: jobEl('jobStart').value };
  // A job being edited keeps its own timezone.
  schedule.timezone = shownJobs.find((j) => j.id === editingJobId)?.schedule.timezone || browserTimezone();
  if (unit === 'minutes' || unit === 'hours') {
    schedule.weekdays = checkedChips('jobWeekdays');
    if (!schedule.weekdays.length) throw new Error('Pick at least one day of the week.');
    if (jobEl('jobLimitHours').checked) Object.assign(schedule, { from: jobEl('jobFrom').value, to: jobEl('jobTo').value });
    if (schedule.from === '' || schedule.to === '') throw new Error('Fill in both hours, or untick "Only between certain hours".');
    return schedule;
  }
  schedule.times = [...document.querySelectorAll('#jobTimes input')].map((t) => t.value);
  if (schedule.times.includes('')) throw new Error('Fill in every time, or remove the empty one.');
  if (unit === 'weeks') schedule.weekdays = checkedChips('jobWeekdays');
  if (unit === 'months') {
    if (jobEl('jobMonthMode').value === 'weekday') schedule.monthWeekday = { nth: jobEl('jobNth').value, weekday: jobEl('jobNthDay').value };
    else schedule.monthDays = checkedChips('jobMonthDays');
  }
  return schedule;
}

async function loadAlwaysOn() {
  loadClaudeTasks();
  const scopeVal = document.getElementById('activityScopeSelect').value;
  const activityBiz = scopeVal === 'all' ? 'all' : state.activeBusinessId;
  const [{ jobs }, st] = await Promise.all([
    api(`/api/schedule?businessId=${encodeURIComponent(state.activeBusinessId)}`),
    api(`/api/status?businessId=${encodeURIComponent(activityBiz)}`),
  ]);
  renderActivity(st.activity || []);
  shownJobs = jobs;
  if (editingJobId && !jobs.some((j) => j.id === editingJobId)) fillJobForm(null);
  const el = document.getElementById('jobsList');
  if (!jobs.length) {
    el.innerHTML = '<div class="hint-box">No recurring jobs yet for this business. Add one above to put it on autopilot.</div>';
    return;
  }
  el.innerHTML = jobs
    .map(
      (j) => `
      <div class="item-card">
        <div>
          <div class="item-title">${esc(j.name)}
            <span class="badge ${j.lastStatus === 'error' ? 'badge-err' : j.lastStatus === 'ok' ? 'badge-ok' : 'badge-info'}">${esc(jobWhen(j))}</span>
          </div>
          <div class="item-sub">${esc(j.prompt)}</div>
          <div class="item-sub">${esc(jobNextRun(j))}</div>
          <div class="item-sub">Last run: ${fmtTime(j.lastRunAt)} ${j.lastSummary ? '• ' + esc(j.lastSummary.slice(0, 120)) : ''}</div>
        </div>
        <div class="item-actions">
          <button class="btn btn-secondary btn-sm" onclick="runJobNow('${esc(j.id)}')">Run Now</button>
          <button class="btn btn-secondary btn-sm" onclick="editJob('${esc(j.id)}')">Edit</button>
          <button class="btn btn-secondary btn-sm" onclick="toggleJob('${esc(j.id)}', ${!j.enabled})">${j.enabled ? 'Pause' : 'Resume'}</button>
          <button class="btn btn-danger btn-sm" onclick="deleteJob('${esc(j.id)}')">Delete</button>
        </div>
      </div>`
    )
    .join('');
}

window.runJobNow = async (id) => {
  await api(`/api/schedule/${id}/run`, { method: 'POST', body: '{}' });
  loadAlwaysOn();
};

window.editJob = (id) => {
  fillJobForm(shownJobs.find((j) => j.id === id));
  jobEl('jobForm').scrollIntoView({ block: 'center' });
  jobEl('jobName').focus({ preventScroll: true });
};

window.toggleJob = async (id, enabled) => {
  await api(`/api/schedule/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) });
  loadAlwaysOn();
};

window.deleteJob = async (id) => {
  await api(`/api/schedule/${id}`, { method: 'DELETE' });
  loadAlwaysOn();
};

document.getElementById('activityScopeSelect').addEventListener('change', loadAlwaysOn);
document.getElementById('refreshActivityBtn').addEventListener('click', loadAlwaysOn);
fillJobForm(null);
jobEl('addJobTimeBtn').addEventListener('click', () => addJobTimeRow('16:00'));
jobEl('jobCancelBtn').addEventListener('click', () => fillJobForm(null));
jobEl('jobMonthMode').addEventListener('change', syncJobForm);
jobEl('jobLimitHours').addEventListener('change', syncJobForm);
jobEl('jobUnit').addEventListener('change', () => {
  // Minutes and hours run any day unless limited. Weeks start from today's weekday.
  const unit = jobEl('jobUnit').value;
  if (unit === 'weeks') setChips('jobWeekdays', [new Date().getDay()]);
  else setChips('jobWeekdays', [0, 1, 2, 3, 4, 5, 6]);
  syncJobForm();
});
jobEl('jobForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const error = jobEl('jobError');
  error.hidden = true;
  try {
    const body = {
      name: jobEl('jobName').value.trim(),
      prompt: jobEl('jobPrompt').value.trim(),
      schedule: readJobSchedule(),
      taskType: jobEl('jobTaskType').value,
    };
    if (editingJobId) await api(`/api/schedule/${editingJobId}`, { method: 'PATCH', body: JSON.stringify(body) });
    else await api('/api/schedule', { method: 'POST', body: JSON.stringify({ ...body, businessId: state.activeBusinessId }) });
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
    return;
  }
  fillJobForm(null);
  loadAlwaysOn();
});

function renderChatProviderOptions(providers) {
  const sel = document.getElementById('providerSelect');
  if (!sel || !Array.isArray(providers) || providers.length === 0) return;
  const prev = sel.value || 'auto';
  sel.innerHTML = `<option value="auto">Auto (Best Available)</option>${providers
    .map((p) => {
      const mark = p.status === 'ready' ? '✓ ' : '';
      return `<option value="${esc(p.id)}">${mark}${esc(p.label)}</option>`;
    })
    .join('')}`;
  if ([...sel.options].some((o) => o.value === prev)) {
    sel.value = prev;
  }
}

function syncKeyFormFields() {
  const sel = document.getElementById('keyProviderSelect');
  if (!sel || !state.config) return;
  const id = sel.value;
  const meta = PROVIDER_META[id];
  if (!meta) return;

  const keyInfo = state.config.secrets?.keys?.[id] || (id === 'openai-api'
    ? { saved: state.config.secrets?.hasOpenAiKey, preview: state.config.secrets?.openAiKeyPreview, fromEnv: state.config.secrets?.openAiKeyFromEnv }
    : { saved: false, preview: '', fromEnv: false });
  const provCfg = state.config.providers?.[meta.configKey] || {};

  const statusBox = document.getElementById('selectedKeyStatus');
  if (keyInfo.saved) {
    statusBox.textContent = `Saved key: ${keyInfo.preview}${keyInfo.fromEnv ? ' (from environment variable)' : ''}`;
  } else {
    statusBox.textContent = 'No API key saved yet for this provider.';
  }

  const helpLink = document.getElementById('providerKeyHelpLink');
  if (helpLink && meta.keyHelpUrl) {
    helpLink.href = meta.keyHelpUrl;
    helpLink.textContent = meta.keyHelpLabel || 'Where do I get a key?';
  }

  const keyInput = document.getElementById('providerApiKeyInput');
  keyInput.value = '';
  keyInput.placeholder = keyInfo.saved
    ? 'Leave blank to keep saved key, or paste a new one'
    : meta.placeholder;

  document.getElementById('providerModelInput').value = provCfg.model || meta.defaultModel || '';
  document.getElementById('providerModelInput').placeholder = meta.defaultModel || 'e.g. openai/gpt-6-luna';

  const baseWrap = document.getElementById('providerBaseUrlWrap');
  baseWrap.classList.toggle('hidden', !meta.showBaseUrl);
  if (meta.showBaseUrl) {
    document.getElementById('providerBaseUrlInput').value = provCfg.baseUrl || meta.defaultBaseUrl || '';
    document.getElementById('providerBaseUrlInput').placeholder = meta.defaultBaseUrl || 'https://openrouter.ai/api/v1';
  }

  const labelWrap = document.getElementById('customLabelWrap');
  if (labelWrap) {
    labelWrap.classList.toggle('hidden', !meta.showLabel);
    if (meta.showLabel) {
      document.getElementById('customProviderLabelInput').value = provCfg.label || '';
    }
  }
}

// ---- AI Brains (Providers) ----
async function loadProviders() {
  const [{ providers }, cfg] = await Promise.all([api('/api/providers/health'), api('/api/config')]);
  state.config = cfg;
  state.providers = providers;
  renderChatProviderOptions(providers);

  document.getElementById('providerCards').innerHTML = providers
    .map(
      (p) => `
      <div class="card">
        <div class="card-head">
          <h2>${esc(p.label)}</h2>
          <span class="badge ${p.status === 'ready' ? 'badge-ok' : p.status === 'needs_key' ? 'badge-warn' : 'badge-err'}">${esc(p.status)}</span>
        </div>
        <div class="item-sub">${esc(p.message)}</div>
        <div class="item-sub">Model: ${esc(p.model || 'default')}</div>
        <div class="mt-12">
          <button class="btn btn-secondary btn-sm" onclick="testProvider('${esc(p.id)}', this)">Test Connection</button>
          <div class="item-sub" id="test-res-${esc(p.id)}"></div>
        </div>
      </div>`
    )
    .join('');

  loadTelegram();

  syncKeyFormFields();

  document.getElementById('defaultOrderInput').value = (cfg.providers?.defaultOrder || []).join(', ');
  document.getElementById('claudeModelInput').value = cfg.providers?.claudeCli?.model || '';
  document.getElementById('codexModelInput').value = cfg.providers?.codexCli?.model || '';
  document.getElementById('openaiModelInput').value = cfg.providers?.openaiApi?.model || 'gpt-6-luna';
  document.getElementById('autonomousToggle').checked = Boolean(cfg.alwaysOn?.autonomousSelfModify);
}

const goToChatBtn = document.getElementById('goToChatFromBrainsBtn');
if (goToChatBtn) {
  goToChatBtn.addEventListener('click', () => {
    const chatNav = document.querySelector('.nav-btn[data-view="chat"]');
    if (chatNav) chatNav.click();
  });
}

const keyProviderSelect = document.getElementById('keyProviderSelect');
if (keyProviderSelect) keyProviderSelect.addEventListener('change', syncKeyFormFields);

window.testProvider = async (id, btn) => {
  const out = document.getElementById(`test-res-${id}`);
  btn.disabled = true;
  out.textContent = 'Testing...';
  try {
    const res = await api('/api/providers/test', { method: 'POST', body: JSON.stringify({ providerId: id }) });
    out.textContent = `OK (${res.durationMs}ms): ${res.reply}`;
  } catch (err) {
    out.textContent = `Failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
};

document.getElementById('refreshHealthBtn').addEventListener('click', loadProviders);

// ---- Telegram ----
let telegramTimer = null;

const telegramUrl = () => `/api/telegram?businessId=${encodeURIComponent(state.activeBusinessId)}`;

async function loadTelegram() {
  clearTimeout(telegramTimer);
  const box = document.getElementById('telegramStatus');
  try {
    const tg = await api(telegramUrl());
    document.getElementById('telegramDisconnectBtn').hidden = !tg.connected;
    if (!tg.connected) box.textContent = 'Not connected yet.';
    else if (tg.paired) box.textContent = `Linked to user ID ${tg.userId} through @${tg.botUsername}.`;
    else if (!tg.userId) box.textContent = 'Enter your bot token and user ID below to finish linking.';
    else box.textContent = `Almost done: open @${tg.botUsername} in Telegram and send it this code: ${tg.pairCode}. It only works from user ID ${tg.userId}, so if the bot does not answer, check that number.`;
    if (tg.error) box.textContent += ` Problem: ${tg.error}`;
    if (tg.connected && !tg.paired) telegramTimer = setTimeout(loadTelegram, 3000);
  } catch (err) {
    box.textContent = `Could not check Telegram: ${err.message}`;
  }
}

document.getElementById('telegramForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('telegramTokenInput');
  const userId = document.getElementById('telegramUserIdInput').value.trim();
  try {
    await api(telegramUrl(), { method: 'PUT', body: JSON.stringify({ token: input.value.trim(), userId }) });
    input.value = '';
    loadTelegram();
  } catch (err) {
    document.getElementById('telegramStatus').textContent = err.message;
  }
});

document.getElementById('telegramDisconnectBtn').addEventListener('click', async () => {
  if (!confirm('Disconnect Telegram?')) return;
  await api(telegramUrl(), { method: 'DELETE' });
  loadTelegram();
});

document.getElementById('secretForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('secretSaveMsg');
  const id = document.getElementById('keyProviderSelect').value;
  const meta = PROVIDER_META[id];
  if (!meta) return;
  const key = document.getElementById('providerApiKeyInput').value.trim();
  const model = document.getElementById('providerModelInput').value.trim();
  const baseUrl = meta.showBaseUrl ? document.getElementById('providerBaseUrlInput').value.trim() : '';
  const customLabel = meta.showLabel ? document.getElementById('customProviderLabelInput').value.trim() : '';

  msg.style.color = 'var(--primary)';
  msg.textContent = 'Saving...';
  try {
    if (key) {
      await api('/api/secrets', { method: 'PUT', body: JSON.stringify({ [meta.secretKey]: key }) });
    }
    const provPatch = {};
    if (model || meta.configKey === 'customApi') provPatch.model = model;
    if (meta.showBaseUrl) provPatch.baseUrl = baseUrl;
    if (meta.showLabel && customLabel) provPatch.label = customLabel;
    if (Object.keys(provPatch).length > 0) {
      await api('/api/config', { method: 'PUT', body: JSON.stringify({ providers: { [meta.configKey]: provPatch } }) });
    }
    document.getElementById('providerApiKeyInput').value = '';
    msg.textContent = 'Saved!';
    setTimeout(() => (msg.textContent = ''), 2500);
    await loadProviders();
  } catch (err) {
    msg.style.color = 'var(--danger)';
    msg.textContent = err.message;
  }
});

const removeKeyBtn = document.getElementById('removeKeyBtn');
if (removeKeyBtn) {
  removeKeyBtn.addEventListener('click', async () => {
    const id = document.getElementById('keyProviderSelect').value;
    const meta = PROVIDER_META[id];
    if (!meta) return;
    if (!confirm('Remove the saved API key for this provider?')) return;
    await api('/api/secrets', { method: 'PUT', body: JSON.stringify({ [meta.secretKey]: '' }) });
    document.getElementById('secretSaveMsg').textContent = 'Removed.';
    setTimeout(() => (document.getElementById('secretSaveMsg').textContent = ''), 2500);
    await loadProviders();
  });
}

document.getElementById('providerSettingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const order = document
    .getElementById('defaultOrderInput')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  await api('/api/config', {
    method: 'PUT',
    body: JSON.stringify({
      alwaysOn: {
        autonomousSelfModify: document.getElementById('autonomousToggle').checked,
      },
      providers: {
        defaultOrder: order.length ? order : ['claude-cli', 'codex-cli', 'openai-api'],
        claudeCli: { model: document.getElementById('claudeModelInput').value.trim() },
        codexCli: { model: document.getElementById('codexModelInput').value.trim() },
        openaiApi: { model: document.getElementById('openaiModelInput').value.trim() || 'gpt-6-luna' },
      },
    }),
  });
  document.getElementById('providerSaveMsg').textContent = 'Saved!';
  setTimeout(() => (document.getElementById('providerSaveMsg').textContent = ''), 2500);
  loadProviders();
});

// ---- Extensions / Self-Improvement ----
async function loadExtensions() {
  const [{ plugins }, { servers }, upgrades, { memories }] = await Promise.all([
    api('/api/plugins'),
    api(`/api/mcp?businessId=${encodeURIComponent(state.activeBusinessId)}`),
    api('/api/upgrades'),
    api(`/api/memory?businessId=${encodeURIComponent(state.activeBusinessId)}`),
  ]);

  document.getElementById('pluginsList').innerHTML = plugins.length
    ? plugins
        .map(
          (p) => `
          <div class="item-card">
            <div>
              <div class="item-title">${esc(p.name)}
                <span class="badge ${p.status === 'active' ? 'badge-ok' : 'badge-err'}">${esc(p.status)}</span>
              </div>
              <div class="item-sub">${esc(p.description)} • ${p.toolCount} tool(s)</div>
              ${p.error ? `<div class="item-sub" style="color:var(--danger)">${esc(p.error)}</div>` : ''}
            </div>
          </div>`
        )
        .join('')
    : '<div class="hint-box">No plugins installed yet.</div>';

  document.getElementById('mcpList').innerHTML = servers.length
    ? servers
        .map(
          (s) => `
          <div class="item-card">
            <div>
              <div class="item-title">${esc(s.name)}
                <span class="badge ${s.connected ? 'badge-ok' : 'badge-warn'}">${s.connected ? 'connected' : 'offline'}</span>
              </div>
              <div class="item-sub">${esc(s.transport)} • ${s.toolCount} tool(s)${s.hasBearerToken ? ` • Bearer token saved (${esc(s.bearerTokenPreview)})` : ''}</div>
              ${s.error ? `<div class="item-sub" style="color:var(--danger)">${esc(s.error)}</div>` : ''}
            </div>
            <div class="item-actions">
              <button class="btn btn-secondary btn-sm" onclick="reconnectMcp('${esc(s.id)}')">Reconnect</button>
              <button class="btn btn-danger btn-sm" onclick="deleteMcp('${esc(s.id)}')">Remove</button>
            </div>
          </div>`
        )
        .join('')
    : '<div class="hint-box">No MCP tool servers connected yet. Click "+ Add MCP Server" or ask PilotryAI in chat.</div>';

  const journalHtml = (upgrades.journal || [])
    .map(
      (u) => `
      <div class="item-card">
        <div>
          <div class="item-title">${esc(u.description)}
            <span class="badge ${u.status === 'applied' ? 'badge-ok' : 'badge-warn'}">${esc(u.status)}</span>
          </div>
          <div class="item-sub">${fmtTime(u.timestamp)} ${u.files ? '• Files: ' + esc(u.files.join(', ')) : ''}</div>
        </div>
        <div class="item-actions">
          ${u.checkpointHash ? `<button class="btn btn-secondary btn-sm" onclick="rollbackTo('${esc(u.checkpointHash)}')">Rollback</button>` : ''}
        </div>
      </div>`
    )
    .join('');

  const commitsHtml = (upgrades.commits || [])
    .slice(0, 6)
    .map(
      (c) => `
      <div class="item-card">
        <div>
          <div class="item-title">${esc(c.subject)} <span class="badge badge-info">${esc(c.shortHash)}</span></div>
          <div class="item-sub">${esc(c.date)}</div>
        </div>
        <div class="item-actions">
          <button class="btn btn-ghost btn-sm" onclick="rollbackTo('${esc(c.hash)}')">Restore</button>
        </div>
      </div>`
    )
    .join('');

  document.getElementById('upgradesList').innerHTML =
    journalHtml + (commitsHtml ? `<h3 class="mt-12">Recent Safety Checkpoints</h3>${commitsHtml}` : '') ||
    '<div class="hint-box">No self-upgrades recorded yet.</div>';

  document.getElementById('memoryList').innerHTML = memories.length
    ? memories
        .map(
          (m) => `
          <div class="item-card">
            <div>
              <div class="item-title">${esc(m.content)}
                <span class="badge badge-info">${esc(m.category)}</span>
                ${m.businessId === 'global' ? '<span class="badge badge-ok">global</span>' : ''}
              </div>
              <div class="item-sub">${fmtTime(m.createdAt)} • source: ${esc(m.source)}</div>
            </div>
            <button class="btn btn-danger btn-sm" onclick="deleteMemory('${esc(m.id)}')">Forget</button>
          </div>`
        )
        .join('')
    : '<div class="hint-box">Nothing saved in memory yet.</div>';
}

window.reconnectMcp = async (id) => {
  try {
    await api(`/api/mcp/${id}/reconnect`, { method: 'POST', body: '{}' });
  } catch (err) {
    alert(err.message);
  }
  loadExtensions();
  loadStatus();
};

window.deleteMcp = async (id) => {
  await api(`/api/mcp/${id}`, { method: 'DELETE' });
  loadExtensions();
  loadStatus();
};

window.rollbackTo = async (hash) => {
  if (!confirm(`Restore PilotryAI to checkpoint ${hash.slice(0, 7)}?`)) return;
  const res = await api('/api/upgrades/rollback', { method: 'POST', body: JSON.stringify({ commitHash: hash }) });
  alert(res.message);
  loadExtensions();
};

window.deleteMemory = async (id) => {
  await api(`/api/memory/${id}`, { method: 'DELETE' });
  loadExtensions();
};

document.getElementById('reloadPluginsBtn').addEventListener('click', async () => {
  await api('/api/plugins/reload', { method: 'POST', body: '{}' });
  loadExtensions();
  loadStatus();
});

document.getElementById('runReflectBtn').addEventListener('click', async (e) => {
  const btn = e.target;
  btn.disabled = true;
  btn.textContent = 'Reviewing...';
  try {
    const res = await api('/api/upgrades/reflect', { method: 'POST', body: '{}' });
    alert(res.reply);
  } catch (err) {
    alert(`Self-improvement cycle error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run Self-Improvement Cycle Now';
    loadExtensions();
    loadStatus();
  }
});

document.getElementById('memoryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const content = document.getElementById('memoryInput').value.trim();
  if (!content) return;
  const scope = document.getElementById('memoryScopeSelect').value;
  await api('/api/memory', {
    method: 'POST',
    body: JSON.stringify({
      category: scope === 'global' ? 'global' : 'fact',
      businessId: scope === 'global' ? 'global' : state.activeBusinessId,
      content,
    }),
  });
  document.getElementById('memoryInput').value = '';
  loadExtensions();
});

// ---- Modals ----
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.getElementById(btn.dataset.close).classList.add('hidden');
  });
});

document.getElementById('openAddBizModalBtn').addEventListener('click', () => {
  closeMobileSidebar();
  document.getElementById('addBizForm').reset();
  document.getElementById('addBizSaveMsg').textContent = '';
  document.getElementById('addBizModal').classList.remove('hidden');
});

document.getElementById('addBizForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('addBizSaveMsg');
  try {
    const ws = document.getElementById('newBizWorkspace').value.trim();
    const res = await api('/api/businesses', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('newBizName').value.trim(),
        mission: document.getElementById('newBizMission').value.trim(),
        workspaces: ws ? [ws] : [],
        setActive: true,
      }),
    });
    state.businesses = res.businesses;
    state.activeBusinessId = res.activeBusinessId;
    state.currentConvId = null;
    document.getElementById('addBizModal').classList.add('hidden');
    renderBusinessSwitcher();
    await Promise.all([loadStatus(), loadConversations()]);
    if (state.activeView === 'hq') await loadHq();
    if (state.activeView === 'always-on') await loadAlwaysOn();
    if (state.activeView === 'extensions') await loadExtensions();
  } catch (err) {
    msg.style.color = 'var(--danger)';
    msg.textContent = err.message;
  }
});

document.getElementById('openPluginModalBtn').addEventListener('click', () => {
  document.getElementById('pluginCode').value = DEFAULT_PLUGIN_TEMPLATE;
  document.getElementById('pluginSaveMsg').textContent = '';
  document.getElementById('pluginModal').classList.remove('hidden');
});

document.getElementById('pluginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('pluginSaveMsg');
  msg.textContent = 'Loading...';
  try {
    await api('/api/plugins', {
      method: 'POST',
      body: JSON.stringify({
        id: document.getElementById('pluginId').value.trim(),
        name: document.getElementById('pluginName').value.trim(),
        description: document.getElementById('pluginDesc').value.trim(),
        code: document.getElementById('pluginCode').value,
      }),
    });
    document.getElementById('pluginModal').classList.add('hidden');
    loadExtensions();
    loadStatus();
  } catch (err) {
    msg.style.color = 'var(--danger)';
    msg.textContent = err.message;
  }
});

document.getElementById('openMcpModalBtn').addEventListener('click', () => {
  document.getElementById('mcpForm').reset();
  document.getElementById('mcpStdioFields').classList.remove('hidden');
  document.getElementById('mcpHttpFields').classList.add('hidden');
  document.getElementById('mcpSaveMsg').textContent = '';
  document.getElementById('mcpModal').classList.remove('hidden');
});

document.getElementById('mcpTransport').addEventListener('change', (e) => {
  const isHttp = e.target.value === 'http';
  document.getElementById('mcpStdioFields').classList.toggle('hidden', isHttp);
  document.getElementById('mcpHttpFields').classList.toggle('hidden', !isHttp);
});

document.getElementById('mcpForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('mcpSaveMsg');
  msg.textContent = 'Connecting...';
  const transport = document.getElementById('mcpTransport').value;
  try {
    await api('/api/mcp', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('mcpName').value.trim(),
        businessId: state.activeBusinessId,
        transport,
        command: document.getElementById('mcpCommand').value.trim(),
        args: document.getElementById('mcpArgs').value.trim(),
        url: document.getElementById('mcpUrl').value.trim(),
        bearerToken: document.getElementById('mcpBearerToken').value.trim(),
      }),
    });
    document.getElementById('mcpModal').classList.add('hidden');
    loadExtensions();
    loadStatus();
  } catch (err) {
    msg.style.color = 'var(--danger)';
    msg.textContent = err.message;
  }
});

// ---- Boot ----
(async () => {
  await loadBusinesses();
  await Promise.all([loadStatus(), loadConversations()]);
  api('/api/providers/health')
    .then(({ providers }) => {
      state.providers = providers;
      renderChatProviderOptions(providers);
    })
    .catch(() => {});
  setFilesOpen(!filesOverlay.matches && localStorage.getItem('filesPanel') !== 'closed');
  connectSSE();
  setInterval(loadStatus, 15000);
})();
