// When a job runs. A job's schedule is:
//   { unit: 'minutes'|'hours'|'days'|'weeks'|'months', every, timezone, start: 'YYYY-MM-DD',
//     times: ['HH:MM'],                 days, weeks and months
//     weekdays: [0-6],                  weeks; also limits minutes and hours (0 is Sunday)
//     from, to: 'HH:MM',                optional hours of the day for minutes and hours
//     monthDays: [1-31 | 'last']  or  monthWeekday: { nth: 1-4 | 'last', weekday: 0-6 } }   months
// Older jobs have only everyMinutes, or runTimes and timezone. scheduleOf reads all three.

const UNITS = ['minutes', 'hours', 'days', 'weeks', 'months'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_MS = 86400000;

function invalid(message) {
  return Object.assign(new Error(`Invalid schedule: ${message}`), { status: 400 });
}

export function isTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Accepts "4pm", "4:30 PM" or "16:30" and returns "16:30". Throws on anything else. */
export function parseTime(value) {
  const m = String(value).trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?(?:m\.?)?$/i);
  let hour = m ? Number(m[1]) : NaN;
  const minute = m ? Number(m[2] || 0) : NaN;
  const half = m?.[3]?.toLowerCase();
  const valid = half ? hour >= 1 && hour <= 12 : Boolean(m?.[2]) && hour <= 23;
  if (!valid || minute > 59) throw invalid(`"${value}" is not a time. Use a time like 8am or 4:30 PM.`);
  if (half) hour = (hour % 12) + (half === 'p' ? 12 : 0);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

const listOf = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]);

export function parseTimes(values) {
  return [...new Set(listOf(values).map(parseTime))].sort();
}

function parseWeekday(value) {
  const text = String(value).trim().toLowerCase();
  const i = /^[0-6]$/.test(text) ? Number(text) : text.length >= 3 ? DAY_NAMES.findIndex((d) => d.toLowerCase().startsWith(text)) : -1;
  if (i === -1) throw invalid(`"${value}" is not a day of the week.`);
  return i;
}

function parseMonthDay(value) {
  if (value === 'last') return value;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 31) throw invalid(`"${value}" is not a day of the month. Use 1 to 31, or "last".`);
  return n;
}

function parseStart(value) {
  const text = String(value);
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== text) throw invalid(`"${value}" is not a date. Use YYYY-MM-DD.`);
  return text;
}

/** Checks what a person or the AI asked for and fills in the gaps. Throws a plain-English error. */
export function parseSchedule(input, now = Date.now()) {
  const unit = String(input?.unit || '');
  if (!UNITS.includes(unit)) throw invalid(`repeat by ${UNITS.join(', ')}.`);
  const every = input.every === undefined || input.every === null || input.every === '' ? 1 : Number(input.every);
  if (!Number.isInteger(every) || every < 1 || every > 1000) throw invalid('"every" must be a whole number from 1 to 1000.');
  if (input.timezone && !isTimezone(input.timezone)) throw invalid(`"${input.timezone}" is not a timezone.`);
  const timezone = input.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = localStamp(now, timezone).slice(0, 10);
  const schedule = { unit, every, timezone, start: input.start ? parseStart(input.start) : today };
  const weekdays = [...new Set(listOf(input.weekdays).map(parseWeekday))].sort();

  if (unit === 'minutes' || unit === 'hours') {
    if (weekdays.length && weekdays.length < 7) schedule.weekdays = weekdays;
    if (input.from || input.to) {
      if (!input.from || !input.to) throw invalid('give both a start and an end hour.');
      schedule.from = parseTime(input.from);
      schedule.to = parseTime(input.to);
      if (schedule.from === schedule.to) throw invalid('the start and end hours are the same.');
    }
    return schedule;
  }

  schedule.times = parseTimes(input.times);
  if (!schedule.times.length) throw invalid('pick at least one time of day.');
  if (unit === 'weeks') {
    if (!weekdays.length) throw invalid('pick at least one day of the week.');
    schedule.weekdays = weekdays;
  }
  if (unit === 'months') {
    if (input.monthWeekday) {
      const nth = input.monthWeekday.nth === 'last' ? 'last' : Number(input.monthWeekday.nth);
      if (nth !== 'last' && ![1, 2, 3, 4].includes(nth)) throw invalid('use the 1st, 2nd, 3rd, 4th or last weekday of the month.');
      schedule.monthWeekday = { nth, weekday: parseWeekday(input.monthWeekday.weekday) };
    } else {
      schedule.monthDays = [...new Set(listOf(input.monthDays).map(parseMonthDay))].sort((a, b) => (a === 'last' ? 32 : a) - (b === 'last' ? 32 : b));
      if (!schedule.monthDays.length) throw invalid('pick at least one day of the month.');
    }
  }
  return schedule;
}

export function scheduleOf(job) {
  if (job.schedule) return job.schedule;
  const timezone = isTimezone(job.timezone) ? job.timezone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const created = Date.parse(job.createdAt) || 0;
  const base = { every: 1, timezone, start: localStamp(created, timezone).slice(0, 10) };
  if (job.runTimes?.length) return { ...base, unit: 'days', times: job.runTimes };
  return { ...base, unit: 'minutes', every: Math.max(1, Number(job.everyMinutes) || 60) };
}

export function formatTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

function ordinal(n) {
  if (n === 'last') return 'last';
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th';
  return `${n}${suffix}`;
}

function dayList(weekdays) {
  const key = weekdays.join('');
  if (key === '12345') return 'weekdays';
  if (key === '06') return 'weekends';
  return weekdays.map((d) => (weekdays.length === 1 ? DAY_NAMES[d] : DAY_NAMES[d].slice(0, 3))).join(', ');
}

/** Plain English, such as "every 2 weeks on Mon, Fri at 8:00 AM". */
export function describeSchedule(job) {
  const s = scheduleOf(job);
  let text = s.every === 1 ? `every ${s.unit.slice(0, -1)}` : `every ${s.every} ${s.unit}`;
  if (s.weekdays) text += ` on ${dayList(s.weekdays)}`;
  if (s.monthDays) text += ` on the ${s.monthDays.map((d) => (d === 'last' ? 'last day' : ordinal(d))).join(', ')}`;
  if (s.monthWeekday) text += ` on the ${ordinal(s.monthWeekday.nth)} ${DAY_NAMES[s.monthWeekday.weekday]}`;
  if (s.times) text += ` at ${s.times.map(formatTime).join(', ')}`;
  if (s.from) text += ` from ${formatTime(s.from)} to ${formatTime(s.to)}`;
  return text;
}

/** Local wall clock as "YYYY-MM-DD HH:MM", which sorts in time order. */
function localStamp(ms, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
      .formatToParts(ms)
      .map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

// Calendar dates are counted in whole days, so daylight saving never shifts them.
const dayNumber = (date) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;
const dateOf = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (day) => (((day + 4) % 7) + 7) % 7;
const weekOf = (day) => Math.floor((day + 4) / 7); // weeks start on Sunday

function runsOnDay(s, day) {
  const start = dayNumber(s.start);
  if (day < start) return false;
  if (s.unit === 'days') return (day - start) % s.every === 0;
  if (s.unit === 'weeks') return s.weekdays.includes(weekdayOf(day)) && (weekOf(day) - weekOf(start)) % s.every === 0;
  const date = new Date(day * DAY_MS);
  const first = new Date(start * DAY_MS);
  const months = (date.getUTCFullYear() - first.getUTCFullYear()) * 12 + date.getUTCMonth() - first.getUTCMonth();
  if (months % s.every !== 0) return false;
  const dom = date.getUTCDate();
  const length = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  if (s.monthWeekday) {
    if (weekdayOf(day) !== s.monthWeekday.weekday) return false;
    return s.monthWeekday.nth === 'last' ? dom + 7 > length : Math.ceil(dom / 7) === s.monthWeekday.nth;
  }
  // The 31st means the last day in a shorter month.
  return s.monthDays.some((d) => (d === 'last' ? length : Math.min(d, length)) === dom);
}

function intervalMs(s) {
  return s.every * (s.unit === 'hours' ? 60 : 1) * 60 * 1000;
}

function inHourWindow(s, clock) {
  if (!s.from) return true;
  return s.from < s.to ? clock >= s.from && clock <= s.to : clock >= s.from || clock <= s.to;
}

function intervalDayAllowed(s, date) {
  if (date < s.start) return false;
  if (s.weekdays && !s.weekdays.includes(weekdayOf(dayNumber(date)))) return false;
  return true;
}

function intervalConstraintsMet(s, ms) {
  const [today, clock] = localStamp(ms, s.timezone).split(' ');
  return intervalDayAllowed(s, today) && inHourWindow(s, clock);
}

function lastIntervalRunMs(job) {
  if (!job.lastRunAt) return 0;
  const last = Date.parse(job.lastRunAt);
  return Number.isFinite(last) ? last : NaN;
}

/** First UTC millisecond whose local stamp is at or after "YYYY-MM-DD HH:MM". */
function msForLocalStamp(stamp, timeZone) {
  const utcGuess = Date.parse(`${stamp.slice(0, 10)}T00:00:00Z`);
  let lo = utcGuess - 16 * 3600000;
  let hi = utcGuess + 40 * 3600000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (localStamp(mid, timeZone) < stamp) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function nextLocalMidnight(date, timeZone) {
  return msForLocalStamp(`${dateOf(dayNumber(date) + 1)} 00:00`, timeZone);
}

/** Earliest instant at or after `fromMs` when interval day, weekday and hour-window rules allow a run. */
function nextIntervalEligibleMs(s, fromMs) {
  let t = fromMs;
  for (let i = 0; i < 4000; i += 1) {
    const [date, clock] = localStamp(t, s.timezone).split(' ');
    if (date < s.start) {
      const startMs = msForLocalStamp(`${s.start} 00:00`, s.timezone);
      t = startMs > t ? startMs : t + 60000;
      continue;
    }
    if (!intervalDayAllowed(s, date)) {
      const nextMs = nextLocalMidnight(date, s.timezone);
      t = nextMs > t ? nextMs : t + 60000;
      continue;
    }
    if (!inHourWindow(s, clock)) {
      let jump = null;
      if (s.from < s.to) {
        jump = clock < s.from ? msForLocalStamp(`${date} ${s.from}`, s.timezone) : nextLocalMidnight(date, s.timezone);
      } else if (clock > s.to && clock < s.from) {
        jump = msForLocalStamp(`${date} ${s.from}`, s.timezone);
      }
      t = jump && jump > t ? jump : t + 60000;
      continue;
    }
    return t;
  }
  return null;
}

export function isJobDue(job, now = Date.now()) {
  const s = scheduleOf(job);
  if (!s.times) {
    if (!intervalConstraintsMet(s, now)) return false;
    const last = lastIntervalRunMs(job);
    if (!Number.isFinite(last)) return false;
    return now - last >= intervalMs(s);
  }
  // Due when a scheduled time has passed since the job last started, or since it was created, edited or resumed.
  // Several missed times, such as while the computer slept, lead to one catch-up run.
  const [today, clock] = localStamp(now, s.timezone).split(' ');
  const since = localStamp(
    Math.max(Date.parse(job.lastStartedAt) || 0, Date.parse(job.scheduledAt || job.createdAt) || 0),
    s.timezone
  );
  const oldest = dayNumber(since.slice(0, 10));
  for (let day = dayNumber(today); day >= oldest; day -= 1) {
    if (!runsOnDay(s, day)) continue;
    const date = dateOf(day);
    const passed = date === today ? s.times.filter((t) => t <= clock) : s.times;
    if (passed.length) return `${date} ${passed.at(-1)}` > since;
  }
  return false;
}

/** The next run as "YYYY-MM-DD HH:MM" in the job's timezone, or null when the job is paused. */
export function nextRun(job, now = Date.now()) {
  const s = scheduleOf(job);
  if (job.enabled === false) return null;
  if (!s.times) {
    const last = lastIntervalRunMs(job);
    if (!Number.isFinite(last)) return null;
    const dueAfter = job.lastRunAt ? last + intervalMs(s) : now;
    const fromMs = Math.max(now, dueAfter);
    const nextMs = nextIntervalEligibleMs(s, fromMs);
    return nextMs == null ? null : localStamp(nextMs, s.timezone);
  }
  const [today, clock] = localStamp(now, s.timezone).split(' ');
  const first = Math.max(dayNumber(today), dayNumber(s.start));
  const span = 62 + s.every * { days: 1, weeks: 7, months: 31 }[s.unit];
  for (let day = first; day <= first + span; day += 1) {
    if (!runsOnDay(s, day)) continue;
    const date = dateOf(day);
    const time = s.times.find((t) => date > today || t > clock);
    if (time) return `${date} ${time}`;
  }
  return null;
}

/** A job as the page and the AI see it, whichever way it was saved. */
export function presentJob(job) {
  return { ...job, schedule: scheduleOf(job), when: describeSchedule(job), nextRun: nextRun(job) };
}
