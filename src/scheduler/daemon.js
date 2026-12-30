import { isJobDue } from './times.js';
import { buildScheduledJobMessage, jobTimezone } from './job-message.js';

export class AlwaysOnScheduler {
  constructor({ configManager, store, agentEngine, onHeartbeat = null, getTelegram = null }) {
    this.configManager = configManager;
    this.store = store;
    this.agentEngine = agentEngine;
    this.onHeartbeat = onHeartbeat;
    this.getTelegram = typeof getTelegram === 'function' ? getTelegram : () => null;
    this.timer = null;
    this.lastHeartbeatAt = null;
    this.lastSelfImproveAt = Date.now();
    this.runningTick = false;
  }

  start() {
    if (this.timer) return;
    this.lastHeartbeatAt = new Date().toISOString();
    // Still "running" from before a restart. It may have been half done, so wait for its next time
    // instead of repeating it.
    for (const job of this.store.listJobs()) {
      if (job.lastStatus === 'running') {
        this.store.updateJob(job.id, { lastStatus: 'error', lastSummary: 'Interrupted by a restart. It will run again at its next scheduled time.' });
      }
    }
    // Tick every 15 seconds to evaluate heartbeat & due jobs
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, 15000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick() {
    if (this.runningTick) return;
    const cfg = this.configManager.get();
    this.lastHeartbeatAt = new Date().toISOString();
    if (this.onHeartbeat) {
      this.onHeartbeat({
        enabled: Boolean(cfg.alwaysOn?.enabled),
        lastHeartbeatAt: this.lastHeartbeatAt,
        busy: this.agentEngine.busy,
      });
    }

    if (!cfg.alwaysOn?.enabled || this.agentEngine.busy) return;
    this.runningTick = true;

    try {
      const now = Date.now();
      const jobs = this.store.listJobs();
      for (const job of jobs) {
        if (!job.enabled) continue;
        if (isJobDue(job, now)) {
          await this.runJobNow(job.id);
          // Run one job per tick so we stay responsive
          break;
        }
      }

      const selfImproveMin = Number(cfg.alwaysOn?.selfImproveIntervalMin) || 360;
      if (
        cfg.alwaysOn?.autonomousSelfModify &&
        selfImproveMin > 0 &&
        !this.agentEngine.busy &&
        now - this.lastSelfImproveAt >= selfImproveMin * 60 * 1000
      ) {
        this.lastSelfImproveAt = now;
        await this.agentEngine.runSelfReflection().catch(() => {});
      }
    } finally {
      this.runningTick = false;
    }
  }

  async runJobNow(jobId) {
    const job = this.store.listJobs().find((j) => j.id === jobId);
    if (!job) throw new Error(`Scheduled job "${jobId}" not found.`);

    const bizId = job.businessId || 'main-business';
    const startedAt = new Date().toISOString();
    this.store.updateJob(job.id, { lastStartedAt: startedAt, lastRunAt: startedAt, lastStatus: 'running' });
    this.store.logActivity({
      level: 'info',
      category: 'schedule',
      businessId: bizId,
      message: `Running scheduled job: "${job.name}".`,
    });

    try {
      let recentTelegram = [];
      try {
        const bridge = this.getTelegram({ businessId: bizId });
        recentTelegram = bridge?.recentOutbound?.(bizId) || [];
      } catch {
        recentTelegram = [];
      }
      const res = await this.agentEngine.runTurn({
        conversationId: null,
        businessId: bizId,
        userMessage: buildScheduledJobMessage(job, { recentTelegram }),
        userTimezone: jobTimezone(job),
        taskType: job.taskType || 'operations',
        preferredProvider: 'auto',
        source: `job:${job.name}`,
      });
      this.store.updateJob(job.id, {
        lastRunAt: new Date().toISOString(),
        lastStatus: 'ok',
        lastSummary: String(res.reply || '').slice(0, 2000),
      });
      return res;
    } catch (err) {
      this.store.updateJob(job.id, {
        lastRunAt: new Date().toISOString(),
        lastStatus: 'error',
        lastSummary: String(err.message || '').slice(0, 2000),
      });
      throw err;
    }
  }
}
