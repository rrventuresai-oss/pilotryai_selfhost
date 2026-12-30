import { scheduleOf } from './times.js';

const RECENT_TELEGRAM_LIMIT = 6;

export function jobTimezone(job) {
  try {
    return scheduleOf(job).timezone || null;
  } catch {
    return job?.schedule?.timezone || job?.timezone || null;
  }
}

export function buildScheduledJobMessage(job, { recentTelegram = [] } = {}) {
  const prompt = String(job?.prompt || '').trim();
  const lines = [prompt, '', 'SCHEDULED JOB NOTES (follow these even if the saved job instructions say otherwise):'];
  lines.push('- If you message the owner on Telegram, write short plain conversational text. No HTML, Markdown, bold tags, escaped entities, form labels, or internal IDs such as inbox UIDs. Lead with what matters. Use the user\'s local time when you know it.');

  const timezone = jobTimezone(job);
  if (timezone) {
    lines.push(`- This job's timezone is ${timezone}. Use that local time in Telegram messages.`);
  }

  if (job?.lastRunAt) {
    lines.push(`- This job last ran at ${job.lastRunAt}.`);
    if (job.lastSummary) lines.push(`- Last result: ${String(job.lastSummary).slice(0, 2000)}`);
  }

  const recent = (Array.isArray(recentTelegram) ? recentTelegram : [])
    .filter((item) => item && String(item.text || '').trim())
    .slice(-RECENT_TELEGRAM_LIMIT);
  if (recent.length) {
    lines.push('- Telegram messages already sent to the owner recently:');
    for (const item of recent) {
      const when = item.at ? `${item.at}: ` : '';
      lines.push(`  - ${when}${String(item.text).trim().slice(0, 800)}`);
    }
  }

  if (job?.lastRunAt || recent.length) {
    lines.push('- If this run finds the same emails, alerts, or facts the owner was already told, do not send another Telegram about them. Message only when there is something new, unless the job instructions clearly ask for a repeating reminder or a status even when nothing changed.');
  }

  return lines.join('\n');
}
