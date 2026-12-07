const test = require('node:test');
const assert = require('node:assert/strict');
const { runVercelSchedule } = require('../src/vercel');
const vcfg = require('../vercel.json');

const scheduledTime = '2026-12-04T04:30:00.000Z';
const now = () => Date.parse('2026-12-04T04:44:59.000Z');
const env = {
  VERCEL_ENV: 'production', NEWS_DRY_RUN: 'false',
  DATABASE_URL_UNPOOLED: 'postgresql://example.net/news?sslmode=require&channel_binding=require',
};

test('Vercel uses the original run time with jitter and defines a private three-hour schedule', async () => {
  assert.deepEqual(vcfg.schedules['rond-news'], { schedule: '0 2,5,8,11,14,17,20,23 * * *', timezone: 'Asia/Tehran', function: 'api/news' });
  assert.deepEqual(vcfg.functions['api/news.mjs'].experimentalTriggers, [{ type: 'schedule/v1beta' }]);
  const result = await runVercelSchedule({ scheduledTime }, { env: { ...env, NEWS_SCHEDULE_TIMES: '08:00,14:00,20:00' }, now, run: async (timestamp, schedule, options) => {
    assert.equal(timestamp, scheduledTime);
    assert.equal(schedule.timezone, 'Asia/Tehran');
    assert.deepEqual(schedule.times, ['02:00', '05:00', '08:00', '11:00', '14:00', '17:00', '20:00', '23:00']);
    assert.equal(options.config.dryRun, false);
    assert.equal(options.config.maxCandidates, 8);
    assert.equal(options.config.attempts, 2);
    assert.equal(options.config.dbUrl, 'postgresql://example.net/news?sslmode=verify-full&channel_binding=require');
    return { mode: 'production', runKey: '2026-12-04-morning', status: 'success', closed: true, published: 1 };
  } });
  assert.equal(result.newsCount, 1);
});

test('Vercel preview and manual runs stay dry, even with the production flag configured', async () => {
  for (const environments of [{ VERCEL_ENV: 'preview' }, { NEWS_DRY_RUN: undefined }]) {
    await runVercelSchedule({ manual: true }, { env: { ...env, ...environments }, now, run: async (timestamp, schedule, options) => {
      assert.equal(timestamp, new Date(now()).toISOString());
      assert.equal(options.config.dryRun, true);
      assert.equal(options.manual, true);
      return { mode: 'dry-run', runKey: 'preview', payloads: [], stats: { editorErrors: [] } };
    } });
  }
});

test('Vercel rejects unknown slots, stale callbacks and Neon transaction-pooler URLs', async () => {
  const options = { env, now, run: () => assert.fail('must fail before processing') };
  await assert.rejects(runVercelSchedule({ scheduledTime: new Date(now()).toISOString() }, options), /TRIGGER_OUTSIDE_SLOT/);
  await assert.rejects(runVercelSchedule({ scheduledTime: '2026-12-03T16:30:00.000Z' }, options), /VERCEL_SCHEDULE_EXPIRED/);
  await assert.rejects(runVercelSchedule({ scheduledTime }, { ...options,
    env: { ...env, DATABASE_URL_UNPOOLED: 'postgresql://example-pooler.neon.tech/news' } }), /VERCEL_DATABASE_DIRECT_CONNECTION_REQUIRED/);
});

test('the Vercel handler rejects an HTTP request without schedule metadata', async () => {
  const { POST } = await import('../api/news.mjs');
  const response = await POST(new Request('https://example.com/api/news', { method: 'POST' }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'INVALID_SCHEDULE_EVENT' });
});
