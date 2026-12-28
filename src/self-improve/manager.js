import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT_DIR } from '../config.js';

function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: (stdout || '').toString('utf8'),
        stderr: (stderr || '').toString('utf8'),
        error,
      });
    });
  });
}

function isProtectedPath(relPath) {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return (
    normalized === 'data/secrets.json' ||
    normalized.startsWith('.git/') ||
    normalized.startsWith('node_modules/')
  );
}

export class SelfImproveManager {
  constructor({ repoDir = ROOT_DIR, store, onRestartRequested = null, testCommand = null } = {}) {
    this.repoDir = path.resolve(repoDir);
    this.store = store;
    this.onRestartRequested = onRestartRequested;
    this.testCommand = testCommand; // optional override for tests
  }

  async _git(args) {
    return execFileAsync('git', args, { cwd: this.repoDir });
  }

  async ensureGitRepo() {
    const inside = await this._git(['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0) {
      const initRes = await this._git(['init']);
      if (initRes.code !== 0) {
        throw new Error(`Could not initialize git safety history: ${initRes.stderr || initRes.stdout}`);
      }
    }

    const nameCheck = await this._git(['config', 'user.name']);
    if (nameCheck.code !== 0 || !nameCheck.stdout.trim()) {
      await this._git(['config', 'user.name', 'PilotryAI']);
    }
    const emailCheck = await this._git(['config', 'user.email']);
    if (emailCheck.code !== 0 || !emailCheck.stdout.trim()) {
      await this._git(['config', 'user.email', 'agent@pilotryai.local']);
    }

    const headCheck = await this._git(['rev-parse', 'HEAD']);
    if (headCheck.code !== 0) {
      await this._git(['add', '-A']);
      const commitRes = await this._git(['commit', '--allow-empty', '-m', 'Initial PilotryAI checkpoint']);
      if (commitRes.code !== 0) {
        throw new Error(`Could not create initial checkpoint commit: ${commitRes.stderr || commitRes.stdout}`);
      }
    }
  }

  async getHeadCommit() {
    await this.ensureGitRepo();
    const res = await this._git(['rev-parse', 'HEAD']);
    return res.stdout.trim();
  }

  async _runTests() {
    if (this.testCommand) {
      return execFileAsync(this.testCommand.cmd, this.testCommand.args, { cwd: this.repoDir, timeout: 120000 });
    }
    return execFileAsync(process.execPath, ['--test', 'test/harness.test.js'], {
      cwd: this.repoDir,
      timeout: 120000,
    });
  }

  _resolveSafePath(relPath) {
    if (!relPath || typeof relPath !== 'string') {
      throw new Error('Each edit must include a file path.');
    }
    const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (isProtectedPath(cleaned)) {
      throw new Error(`Refusing to modify protected file: ${cleaned}`);
    }
    const abs = path.resolve(this.repoDir, cleaned);
    const repoPrefix = this.repoDir.endsWith(path.sep) ? this.repoDir : this.repoDir + path.sep;
    if (abs !== this.repoDir && !abs.startsWith(repoPrefix)) {
      throw new Error(`Path "${cleaned}" is outside the harness folder.`);
    }
    return { rel: cleaned, abs };
  }

  async applyCoreUpgrade({ description, edits = [], runTests = true, autoRestart = false }) {
    if (!description || !description.trim()) {
      throw new Error('Please provide a plain-English description of the upgrade.');
    }
    if (!Array.isArray(edits) || edits.length === 0) {
      throw new Error('No file edits were provided for the upgrade.');
    }

    await this.ensureGitRepo();

    // If working tree has unrelated changes, commit them first so rollback is always clean
    const statusBefore = await this._git(['status', '--porcelain']);
    if (statusBefore.stdout.trim()) {
      await this._git(['add', '-A']);
      await this._git(['commit', '-m', 'Auto-checkpoint before self-upgrade']);
    }

    const checkpointHash = (await this._git(['rev-parse', 'HEAD'])).stdout.trim();
    const tagName = `backup/pre-upgrade-${Date.now()}`;
    await this._git(['tag', tagName, checkpointHash]);

    const touchedFiles = [];
    try {
      for (const edit of edits) {
        const { rel, abs } = this._resolveSafePath(edit.path);
        if (edit.action === 'delete') {
          if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
          touchedFiles.push(rel);
          continue;
        }
        if (typeof edit.content === 'string') {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, edit.content, 'utf8');
          touchedFiles.push(rel);
        } else if (typeof edit.target === 'string' && typeof edit.replacement === 'string') {
          if (!fs.existsSync(abs)) {
            throw new Error(`Cannot patch missing file: ${rel}`);
          }
          const current = fs.readFileSync(abs, 'utf8');
          if (!current.includes(edit.target)) {
            throw new Error(`Could not find target text in ${rel}`);
          }
          fs.writeFileSync(abs, current.replace(edit.target, edit.replacement), 'utf8');
          touchedFiles.push(rel);
        } else {
          throw new Error(`Edit for "${rel}" must provide "content", "target"+"replacement", or action "delete".`);
        }
      }

      let testSummary = 'Tests skipped.';
      if (runTests) {
        const testRes = await this._runTests();
        const combined = `${testRes.stdout}\n${testRes.stderr}`.trim();
        if (testRes.code !== 0) {
          // Automatic rollback on test failure!
          await this._git(['reset', '--hard', checkpointHash]);
          await this._git(['clean', '-fd', '-e', 'data/']);
          const failRecord = this.store?.recordUpgrade({
            status: 'rolled_back',
            description,
            files: touchedFiles,
            checkpointHash,
            tagName,
            testPassed: false,
            reason: combined.slice(-1200),
          });
          this.store?.logActivity({
            level: 'warn',
            category: 'self-improve',
            message: `Self-upgrade "${description}" did not pass safety checks, so I safely rolled everything back.`,
          });
          this.store?.addMemory({
            category: 'lesson',
            content: `Self-upgrade attempt "${description}" failed tests and was rolled back. Reason snippet: ${combined.slice(-300)}`,
            tags: ['self-improve', 'rollback'],
            source: 'self-improve',
          });
          return {
            ok: false,
            status: 'rolled_back',
            description,
            checkpointHash,
            files: touchedFiles,
            testOutput: combined.slice(-1200),
            message: `The upgrade "${description}" failed automated safety checks, so I automatically restored the previous working version.`,
            record: failRecord,
          };
        }
        testSummary = combined.slice(-600);
      }

      await this._git(['add', '-A']);
      const commitRes = await this._git(['commit', '-m', `Self-upgrade: ${description}`]);
      const newCommitHash = (await this._git(['rev-parse', 'HEAD'])).stdout.trim();

      const okRecord = this.store?.recordUpgrade({
        status: 'applied',
        description,
        files: touchedFiles,
        checkpointHash,
        commitHash: newCommitHash,
        tagName,
        testPassed: runTests ? true : null,
        commitOutput: commitRes.stdout.trim(),
      });
      this.store?.logActivity({
        level: 'info',
        category: 'self-improve',
        message: `Applied self-upgrade: "${description}". Safety checks passed and changes were saved.`,
      });

      if (autoRestart && typeof this.onRestartRequested === 'function') {
        setTimeout(() => this.onRestartRequested(`Self-upgrade: ${description}`), 400);
      }

      return {
        ok: true,
        status: 'applied',
        description,
        checkpointHash,
        commitHash: newCommitHash,
        files: touchedFiles,
        testOutput: testSummary,
        restartScheduled: Boolean(autoRestart),
        message: `Upgrade "${description}" passed all checks and is now live${autoRestart ? ' (restarting to reload).' : '.'}`,
        record: okRecord,
      };
    } catch (err) {
      await this._git(['reset', '--hard', checkpointHash]).catch(() => {});
      await this._git(['clean', '-fd', '-e', 'data/']).catch(() => {});
      this.store?.recordUpgrade({
        status: 'rolled_back',
        description,
        files: touchedFiles,
        checkpointHash,
        tagName,
        testPassed: false,
        reason: err.message,
      });
      this.store?.logActivity({
        level: 'error',
        category: 'self-improve',
        message: `Self-upgrade "${description}" hit an error and was safely rolled back: ${err.message}`,
      });
      return {
        ok: false,
        status: 'rolled_back',
        description,
        checkpointHash,
        files: touchedFiles,
        message: `Upgrade "${description}" hit an error (${err.message}) and was safely rolled back.`,
      };
    }
  }

  async rollbackTo(commitHash) {
    if (!commitHash || !/^[0-9a-f]{7,40}$/i.test(commitHash)) {
      throw new Error('Invalid checkpoint ID for rollback.');
    }
    await this.ensureGitRepo();
    const res = await this._git(['reset', '--hard', commitHash]);
    if (res.code !== 0) {
      throw new Error(`Rollback failed: ${res.stderr || res.stdout}`);
    }
    await this._git(['clean', '-fd', '-e', 'data/']);
    const record = this.store?.recordUpgrade({
      status: 'manual_rollback',
      description: `Manually rolled back harness to checkpoint ${commitHash.slice(0, 7)}`,
      commitHash,
    });
    this.store?.logActivity({
      level: 'warn',
      category: 'self-improve',
      message: `Rolled back the harness to saved checkpoint ${commitHash.slice(0, 7)}.`,
    });
    return {
      ok: true,
      commitHash,
      message: `Restored the harness to checkpoint ${commitHash.slice(0, 7)}.`,
      record,
    };
  }

  async listUpgrades() {
    const journal = this.store ? this.store.listUpgrades(50) : [];
    let commits = [];
    try {
      await this.ensureGitRepo();
      const logRes = await this._git(['log', '-n', '20', '--pretty=format:%H|%h|%ai|%s']);
      if (logRes.code === 0 && logRes.stdout.trim()) {
        commits = logRes.stdout
          .trim()
          .split(/\r?\n/)
          .map((line) => {
            const [hash, shortHash, date, ...subjectParts] = line.split('|');
            return { hash, shortHash, date, subject: subjectParts.join('|') };
          });
      }
    } catch {
      commits = [];
    }
    return { journal, commits };
  }
}
