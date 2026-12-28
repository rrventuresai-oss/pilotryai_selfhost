import { spawn } from 'node:child_process';

function formatPrompt(systemPrompt, messages) {
  const parts = [];
  if (systemPrompt && systemPrompt.trim()) {
    parts.push(`SYSTEM INSTRUCTIONS:\n${systemPrompt.trim()}`);
  }
  for (const msg of messages || []) {
    const label = msg.role === 'assistant' ? 'ASSISTANT' : msg.role === 'tool' ? 'TOOL RESULT' : 'USER';
    parts.push(`${label}:\n${msg.content}`);
  }
  return parts.join('\n\n---\n\n');
}

function runProcess(command, args, { stdinText = '', timeoutMs = 120000, signal, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const child = spawn(command, args, {
      shell: isWin,
      windowsHide: true,
      cwd: cwd || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let finished = false;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      try { child.kill(); } catch { /* ignore */ }
      reject(err);
    };

    const onAbort = () => fail(new Error('Request cancelled.'));
    if (signal) {
      if (signal.aborted) return fail(new Error('Request cancelled.'));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
    }

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => fail(err));
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve({ code, stdout, stderr });
    });

    if (stdinText) {
      child.stdin.write(stdinText, 'utf8');
    }
    child.stdin.end();
  });
}

export class ClaudeCliProvider {
  constructor(configManager) {
    this.id = 'claude-cli';
    this.label = 'Claude Subscription (CLI)';
    this.configManager = configManager;
  }

  _settings() {
    const cfg = this.configManager.get();
    return cfg.providers?.claudeCli || { enabled: true, command: 'claude', model: '' };
  }

  async checkHealth() {
    const settings = this._settings();
    if (!settings.enabled) {
      return { id: this.id, label: this.label, enabled: false, available: false, status: 'disabled', message: 'Turned off in settings.' };
    }
    try {
      const res = await runProcess(settings.command || 'claude', ['--version'], { timeoutMs: 8000 });
      if (res.code === 0) {
        const version = (res.stdout || res.stderr).trim().split(/\r?\n/)[0];
        return {
          id: this.id,
          label: this.label,
          enabled: true,
          available: true,
          status: 'ready',
          version,
          model: settings.model || 'default subscription model',
          message: `Ready (${version || 'installed'}).`,
        };
      }
      return {
        id: this.id,
        label: this.label,
        enabled: true,
        available: false,
        status: 'unavailable',
        message: (res.stderr || res.stdout || 'Claude CLI returned an error.').trim().slice(0, 200),
      };
    } catch (err) {
      return {
        id: this.id,
        label: this.label,
        enabled: true,
        available: false,
        status: 'unavailable',
        message: `Could not run Claude CLI: ${err.message}`,
      };
    }
  }

  async complete({ systemPrompt, messages, signal, timeoutMs = 180000 }) {
    const settings = this._settings();
    if (!settings.enabled) throw new Error('Claude CLI is disabled in settings.');

    const args = ['-p', '--output-format', 'text'];
    if (settings.model && settings.model.trim()) {
      args.push('--model', settings.model.trim());
    }
    const prompt = formatPrompt(systemPrompt, messages);
    const res = await runProcess(settings.command || 'claude', args, {
      stdinText: prompt,
      timeoutMs,
      signal,
    });

    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim();
      throw new Error(`Claude CLI failed: ${detail.slice(0, 500)}`);
    }

    const text = res.stdout.trim();
    if (!text) {
      throw new Error('Claude CLI returned an empty response.');
    }

    return {
      text,
      provider: this.id,
      model: settings.model || 'claude-subscription',
      usage: null,
      raw: res.stdout,
    };
  }
}
