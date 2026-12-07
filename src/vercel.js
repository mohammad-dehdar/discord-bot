const { execute } = require('./index');
const { request, fetchPublic, delay } = require('./network');
const { identifyRun, readSchedule, settings, NewsError } = require('./settings');
const { schedules } = require('../vercel.json');

function databaseUrl(env) {
  const value = env.NEWS_DATABASE_URL || env.DATABASE_URL_UNPOOLED || env.POSTGRES_URL_NON_POOLING;
  let url;
  try { url = new URL(value); } catch { throw new NewsError('VERCEL_DATABASE_MISSING'); }
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || /-pooler(?:\.|$)/.test(url.hostname)) {
    throw new NewsError('VERCEL_DATABASE_DIRECT_CONNECTION_REQUIRED');
  }
  url.searchParams.set('sslmode', 'verify-full');
  return url.href;
}

function timeBudget(now, deadline) {
  const remaining = () => {
    const milliseconds = deadline - now();
    if (milliseconds < 1000) throw new NewsError('VERCEL_NETWORK_DEADLINE');
    return milliseconds;
  };
  const limitRequest = (url, options) => request(url, { ...options, timeout: Math.min(options.timeout, remaining()) });
  return {
    now,
    request: limitRequest,
    fetcher: (url, domains, options) => fetchPublic(url, domains, { ...options, timeout: Math.min(options.timeout, remaining()) }, limitRequest),
    sleep: async milliseconds => {
      if (remaining() - milliseconds < 1000) throw new NewsError('VERCEL_NETWORK_DEADLINE');
      await delay(milliseconds);
    },
  };
}

async function runVercelSchedule({ scheduledTime, manual = false }, options = {}) {
  const { env = process.env, run = execute, now = Date.now } = options;
  const trigger = schedules['rond-news'];
  const [minute, hours] = trigger.schedule.split(' ');
  const times = hours.split(',').map(hour => `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`);
  const schedule = readSchedule({ NEWS_TIMEZONE: trigger.timezone, NEWS_SCHEDULE_TIMES: times.join(',') });
  // Only an explicitly enabled production deployment can post to Discord.
  const preview = manual || env.VERCEL_ENV !== 'production' || env.NEWS_DRY_RUN !== 'false';
  const config = settings(schedule, { ...env, NEWS_DATABASE_URL: databaseUrl(env), NEWS_DRY_RUN: String(preview) });
  config.timeout = Math.min(config.timeout, 20000);
  config.attempts = Math.min(config.attempts, 2);
  config.maxCandidates = Math.min(config.maxCandidates, 8);

  const started = now();
  const timestamp = manual ? new Date(started).toISOString() : scheduledTime;
  if (!manual) {
    identifyRun(timestamp, schedule);
    const age = started - Date.parse(timestamp);
    if (age < -60000 || age > 30 * 60000) throw new NewsError('VERCEL_SCHEDULE_EXPIRED');
  }
  const result = await run(timestamp, schedule, { config, manual, dependencies: timeBudget(now, started + 230000) });
  return {
    mode: result.mode,
    runKey: result.runKey,
    status: result.status || (result.stats?.editorErrors?.length ? 'degraded' : 'preview'),
    closed: result.closed,
    skipped: result.skipped,
    sourceCount: result.stats?.sourcesTotal,
    sourcesSucceeded: result.stats?.sourcesSucceeded,
    sourceErrors: result.stats?.sourceErrors,
    candidateCount: result.stats?.articlesSelected,
    qualified: result.stats?.qualified,
    qualifiedPublishers: result.stats?.qualifiedPublishers,
    publishers: result.stats?.publishers,
    images: result.stats?.images,
    imageSkips: result.stats?.imageSkips,
    newsCount: preview ? (result.payloads || []).reduce((total, payload) => total + payload.embeds.length, 0) : result.published,
    errors: result.errors || result.stats?.editorErrors || [],
  };
}

module.exports = { runVercelSchedule };
