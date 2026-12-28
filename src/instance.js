import path from 'node:path';
import { DEFAULT_CONFIG, DEFAULT_DATA_DIR, readJsonSafe } from './config.js';

// Returns true only if PilotryAI itself (not some other program) answers on its port.
export async function isSoloCommandRunning({ dataDir = DEFAULT_DATA_DIR, timeoutMs = 3000 } = {}) {
  const cfg = readJsonSafe(path.join(dataDir, 'config.json'), {}) || {};
  const port = cfg.port || DEFAULT_CONFIG.port;
  const host = !cfg.host || cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host;
  try {
    const res = await fetch(`http://${host}:${port}/api/status`, { signal: AbortSignal.timeout(timeoutMs) });
    const status = await res.json();
    return status?.name === 'PilotryAI';
  } catch {
    return false;
  }
}
