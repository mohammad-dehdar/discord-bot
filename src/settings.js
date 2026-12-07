const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const slots = ['morning', 'afternoon', 'evening'];
const slotNames = { morning: 'صبح', afternoon: 'ظهر', evening: 'شب' };
const defaultTimes = '02:00,05:00,08:00,11:00,14:00,17:00,20:00,23:00';
const legacyHours = { '08:00': 'morning', '14:00': 'afternoon', '20:00': 'evening' };

class NewsError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function safeError(error, fallback) {
  return error instanceof NewsError ? error.code : fallback;
}

function readSchedule(env = process.env) {
  const timezone = env.NEWS_TIMEZONE || 'Asia/Tehran';
  new Intl.DateTimeFormat('en', { timeZone: timezone });
  const times = (env.NEWS_SCHEDULE_TIMES || defaultTimes).split(',').map(time => time.trim());
  if (times.length > 24 || times.some((time, index) =>
    !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || (index > 0 && times[index - 1] >= time))) {
    throw new NewsError('INVALID_SCHEDULE');
  }
  return { timezone, times };
}

function scheduleSlots(times) {
  return times.map((time, index) => {
    const key = times.length === 3 ? slots[index] : legacyHours[time] || time.replace(':', '');
    const hour = Number(time.slice(0, 2));
    const slot = slots.includes(key) ? key : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
    return { time, key, slot };
  });
}

function localParts(date, timezone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const { year, month, day, hour, minute } = Object.fromEntries(
    formatter.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  return { day: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

function identifyRun(timestamp, schedule, preview = false) {
  if (typeof timestamp !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(timestamp)) {
    throw new NewsError('INVALID_TRIGGER_TIME');
  }
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw new NewsError('INVALID_TRIGGER_TIME');
  const { day, time } = localParts(date, schedule.timezone);
  const index = preview ? Math.max(0, schedule.times.findLastIndex(slot => slot <= time)) : schedule.times.indexOf(time);
  if (index < 0) throw new NewsError('TRIGGER_OUTSIDE_SLOT');
  const slot = scheduleSlots(schedule.times)[index];
  return { key: `${day}-${slot.key}`, slot: slot.slot, day, time: schedule.times.length === 3 ? undefined : slot.time,
    scheduledAt: new Date(Math.floor(date / 60000) * 60000).toISOString() };
}

function settings(schedule, env = process.env) {
  const integer = (name, fallback, min, max) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new NewsError(`INVALID_${name}`);
    return value;
  };
  const boolean = (name, fallback) => {
    const value = env[name] ?? fallback;
    if (!['true', 'false'].includes(value)) throw new NewsError(`INVALID_${name}`);
    return value === 'true';
  };
  const model = env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
  if (!/^gemini-[\w.-]+-flash(?:-lite)?$/.test(model)) throw new NewsError('INVALID_GEMINI_MODEL');
  const configDirectory = env.NEWS_CONFIG_DIR || join(__dirname, '..', 'config');
  return {
    ...schedule,
    dryRun: boolean('NEWS_DRY_RUN', 'true'),
    geminiVerified: boolean('GEMINI_FREE_TIER_VERIFIED', 'false'),
    model, apiKey: env.GEMINI_API_KEY,
    dailyBudget: integer('GEMINI_MAX_REQUESTS_PER_DAY', 0, 0, 100),
    lookbackHours: integer('NEWS_LOOKBACK_HOURS', 24, 1, 24),
    maxCandidates: integer('NEWS_MAX_CANDIDATES_PER_RUN', 20, 1, 20),
    maxArticles: integer('NEWS_MAX_ARTICLES_PER_RUN', 5, 1, 5),
    threshold: integer('NEWS_MIN_IMPORTANCE_SCORE', 7, 1, 10),
    maxPoints: integer('NEWS_MAX_KEY_POINTS', 3, 1, 3),
    retentionDays: integer('NEWS_DEDUP_RETENTION_DAYS', 30, 30, 365),
    timeout: integer('NEWS_REQUEST_TIMEOUT_SECONDS', 30, 2, 30) * 1000,
    attempts: integer('NEWS_MAX_ATTEMPTS', 3, 1, 3),
    dbUrl: env.NEWS_DATABASE_URL,
    webhook: env.DISCORD_WEBHOOK_URL,
    guildId: env.DISCORD_GUILD_ID,
    channelId: env.DISCORD_NEWS_CHANNEL_ID,
    sources: JSON.parse(readFileSync(join(configDirectory, 'sources.json'), 'utf8')),
  };
}

module.exports = { NewsError, safeError, readSchedule, identifyRun, localParts, scheduleSlots, settings, slotNames };
