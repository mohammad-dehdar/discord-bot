const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { PGlite } = require('@electric-sql/pglite');
const { Store } = require('../src/store');
const { readSchedule, identifyRun, settings } = require('../src/settings');
const { execute } = require('../src');
const fixture = require('./fixtures/preview.json');

const schedule = readSchedule({ NEWS_SCHEDULE_TIMES: '08:00,14:00,20:00' });
const at = '2026-12-03T04:30:00.000Z';
const guild = '123456789012345678';
const channel = '234567890123456789';
const message = '345678901234567890';
const source = { id: 'fixture', name: 'Fixture', source_type: 'official', priority: 4, domains: ['example.com'], feed_url: 'https://example.com/rss', enabled: true };
const response = (status, body) => ({ status, headers: {}, text: JSON.stringify(body) });
const config = { ...settings(schedule, {}), sources: [source], dryRun: false, geminiVerified: true, apiKey: 'mock', dailyBudget: 12,
  webhook: 'https://discord.com/api/webhooks/123456789012345678/fixture-token-only-for-tests', guildId: guild, channelId: channel };

function useStore(db) {
  return (unused, run) => run(new Store({
    async query(sql, params) {
      const result = await db.query(sql, params);
      return { ...result, rowCount: result.affectedRows ?? result.rows.length };
    },
  }));
}

function dependencies(feed, time, sendDiscord) {
  return {
    now: () => Date.parse(time),
    fetcher: async url => ({ status: 200, text: feed, url }),
    request: async (url, options) => {
      if (url.hostname === 'generativelanguage.googleapis.com') {
        const input = JSON.parse(JSON.parse(options.body).contents[0].parts[0].text);
        const model = { articles: input.articles.map(article => ({ ...fixture.model.articles[0], article_id: article.article_id })) };
        return response(200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(model) }] } }] });
      }
      if (!options.method) return response(200, { type: 1, guild_id: guild, channel_id: channel });
      return sendDiscord(options);
    },
    sleep: async () => {},
  };
}

async function freshDatabase(path) {
  const db = new PGlite(path);
  await db.exec(await readFile(join(__dirname, '../storage/001-news.sql'), 'utf8'));
  return db;
}

test('the three-hour schedule retains legacy run keys and records new missed slots after rollout', async () => {
  const db = await freshDatabase();
  try {
    const updated = readSchedule({});
    const config = settings(updated, {});
    await useStore(db)(config, async store => {
      await store.open(identifyRun(at, schedule));
      const first = identifyRun('2026-12-03T07:30:00Z', updated);
      await store.recordMissed(first, config);
      assert.equal(await store.run('2026-12-03-0500'), undefined);
      await store.open(first);
      assert.equal((await store.open(identifyRun(at, updated))).run_key, '2026-12-03-morning');
      await store.recordMissed(identifyRun('2026-12-03T16:30:00Z', updated), config);
      assert.equal((await store.run('2026-12-03-1700')).error_summary, 'SLOT_MISSED');
      assert.equal((await store.run(first.key)).status, 'running');
    });
  } finally { await db.close(); }
});

test('production outbox, confirmed article state, restart, missed slot and dry run against PostgreSQL', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rond-news-db-'));
  let db;
  try {
    db = await freshDatabase(directory);
    let sends = 0;
    const feed = await readFile(join(__dirname, 'fixtures/mixed.xml'), 'utf8');
    const result = await execute(at, schedule, {
      config, openStore: useStore(db), dependencies: dependencies(feed, at, async () => {
        sends++;
        const row = (await db.query('SELECT status, discord_message_id FROM rond_news.deliveries')).rows[0];
        assert.deepEqual(row, { status: 'sending', discord_message_id: null });
        assert.equal((await db.query('SELECT status FROM rond_news.articles')).rows[0].status, 'sending');
        return response(200, { id: message, channel_id: channel });
      }),
    });
    assert.equal(result.status, 'success');
    assert.equal(result.published, 1);
    assert.deepEqual(result.confirmedMessages, [message]);
    await db.close();
    db = await freshDatabase(directory);
    const retry = await execute(at, schedule, { config, openStore: useStore(db), dependencies: dependencies(feed, at, () => assert.fail('no repeat')) });
    assert.equal(retry.skipped, true);
    assert.equal(sends, 1);
    const date = '2026-12-03T16:30:00.000Z';
    const preview = await execute(date, schedule, { config: { ...config, dryRun: true }, openStore: useStore(db), dependencies: dependencies(feed, date, () => assert.fail('preview cannot send')) });
    assert.equal(preview.mode, 'dry-run');
    assert.deepEqual(preview.payloads[0].embeds.map(embed => embed.url), ['https://example.com/future']);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM rond_news.news_runs')).rows[0].count, 1);
    let post;
    const evening = await execute(date, schedule, { config, openStore: useStore(db), dependencies: dependencies(feed, date, options => {
      post = JSON.parse(options.body);
      return response(200, { id: '456789012345678901', channel_id: channel });
    }) });
    assert.equal(evening.status, 'success');
    assert.deepEqual(post.embeds.map(embed => embed.url), ['https://example.com/future']);
    const missed = (await db.query("SELECT error_summary FROM rond_news.news_runs WHERE run_key = '2026-12-03-afternoon'")).rows[0];
    assert.equal(missed.error_summary, 'SLOT_MISSED');
  } finally {
    if (db && !db.closed) await db.close();
    if (dirname(resolve(directory)) === resolve(tmpdir())) await rm(directory, { recursive: true, force: true });
  }
});

test('interrupted delivery remains uncertain across retries and quarantines duplicate identities', async () => {
  const db = await freshDatabase();
  try {
    const feed = await readFile(join(__dirname, 'fixtures/mixed.xml'), 'utf8');
    const first = await execute(at, schedule, { config, openStore: useStore(db), dependencies: dependencies(feed, at, async () => {
      throw new Error('timeout with private details');
    }) });
    assert.equal(first.status, 'uncertain');
    assert.equal(first.published, 0);
    const stored = (await db.query('SELECT status, attempts, last_error, discord_message_id FROM rond_news.deliveries')).rows[0];
    assert.deepEqual(stored, { status: 'uncertain', attempts: 1, last_error: 'DISCORD_AMBIGUOUS_NETWORK', discord_message_id: null });
    // Simulate a process that died after persisting its send attempt but before saving the result.
    await db.exec("UPDATE rond_news.articles SET status='sending'; UPDATE rond_news.deliveries SET status='sending';");
    const repeated = await execute(at, schedule, { config, openStore: useStore(db), dependencies: dependencies(feed, at, () => assert.fail('never resend')) });
    assert.equal(repeated.status, 'uncertain');
    assert.equal((await db.query('SELECT last_error FROM rond_news.deliveries')).rows[0].last_error, 'DISCORD_INTERRUPTED_SEND');
    const afternoon = '2026-12-03T10:30:00.000Z';
    const preview = await execute(afternoon, schedule, { config: { ...config, dryRun: true }, openStore: useStore(db), dependencies: dependencies(feed, afternoon, () => assert.fail()) });
    assert.deepEqual(preview.payloads[0].embeds.map(embed => embed.url), ['https://example.com/future']);
  } finally {
    await db.close();
  }
});
