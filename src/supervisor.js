import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isSoloCommandRunning } from './instance.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const LOG_PATH = path.join(DATA_DIR, 'runtime.log');
const PID_PATH = path.join(DATA_DIR, 'pid.json');
const SERVER_PATH = path.join(__dirname, 'server.js');

const RESTART_EXIT_CODE = 75;

fs.mkdirSync(DATA_DIR, { recursive: true });

function writeLog(line) {
  const stamped = `[${new Date().toISOString()}] ${line}\n`;
  try {
    fs.appendFileSync(LOG_PATH, stamped, 'utf8');
  } catch {
    // ignore log write failures
  }
  process.stdout.write(stamped);
}

let child = null;
let shuttingDown = false;
let crashCount = 0;
let lastStartTime = 0;

function writePidFile() {
  try {
    fs.writeFileSync(
      PID_PATH,
      JSON.stringify(
        {
          supervisorPid: process.pid,
          serverPid: child?.pid || null,
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ) + '\n',
      'utf8'
    );
  } catch {
    // ignore
  }
}

function startServer() {
  if (shuttingDown) return;
  lastStartTime = Date.now();
  writeLog('Starting PilotryAI server...');

  child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT_DIR,
    env: { ...process.env, PILOTRYAI_SUPERVISED: '1', SOLO_COMMAND_SUPERVISED: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  writePidFile();
  // If two copies start at the same moment, the one that got the port has the last word.
  child.on('message', (msg) => {
    if (msg?.type === 'port-claimed') writePidFile();
  });

  child.stdout.on('data', (chunk) => {
    const txt = chunk.toString('utf8');
    try { fs.appendFileSync(LOG_PATH, txt, 'utf8'); } catch { /* ignore */ }
    process.stdout.write(txt);
  });

  child.stderr.on('data', (chunk) => {
    const txt = chunk.toString('utf8');
    try { fs.appendFileSync(LOG_PATH, txt, 'utf8'); } catch { /* ignore */ }
    process.stderr.write(txt);
  });

  child.on('exit', async (code, signal) => {
    child = null;
    if (shuttingDown) {
      writeLog('PilotryAI stopped cleanly.');
      cleanupPidFile();
      process.exit(0);
    }

    if (code === RESTART_EXIT_CODE) {
      crashCount = 0;
      writeLog('Reloading PilotryAI after self-upgrade or restart request...');
      setTimeout(startServer, 400);
      return;
    }

    const uptimeMs = Date.now() - lastStartTime;
    if (await isSoloCommandRunning()) {
      exitAsDuplicate();
      return;
    }
    if (shuttingDown) return;
    if (uptimeMs > 30000) {
      crashCount = 0;
    } else {
      crashCount += 1;
    }
    const delayMs = Math.min(30000, 1000 * Math.pow(2, Math.min(crashCount, 5)));
    writeLog(`Server exited (code=${code}, signal=${signal}). Restarting in ${Math.round(delayMs / 1000)}s...`);
    setTimeout(startServer, delayMs);
  });
}

function exitAsDuplicate() {
  writeLog('PilotryAI is already running, so this extra copy is closing.');
  cleanupPidFile();
  process.exit(0);
}

// Only remove the file if it is ours; it may belong to another running copy.
function cleanupPidFile() {
  try {
    const saved = JSON.parse(fs.readFileSync(PID_PATH, 'utf8'));
    if (saved.supervisorPid === process.pid) fs.rmSync(PID_PATH, { force: true });
  } catch {
    // ignore
  }
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  writeLog('Shutting down supervisor...');
  if (child) {
    try { child.kill(); } catch { /* ignore */ }
    setTimeout(() => {
      cleanupPidFile();
      process.exit(0);
    }, 1500);
  } else {
    cleanupPidFile();
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (await isSoloCommandRunning()) {
  exitAsDuplicate();
} else {
  startServer();
}
