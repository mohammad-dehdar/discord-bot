const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { readSchedule, identifyRun, settings } = require('../src/settings');
const { parseFeed, loadFeeds, normalizeArticle, groupArticles } = require('../src/articles');
const { fetchPublic, isPublicAddress } = require('../src/network');
const { buildDigest, embedSize, sendDelivery, verifyDestination } = require('../src/discord');
const { edit, validateEditorial } = require('../src/editor');
const { selectImage } = require('../src/images');
const workflow = require('../workflows/news-bot.workflow.json');
const fixture = require('./fixtures/preview.json');

const schedule = readSchedule({});
const run = identifyRun('2026-12-03T04:30:00Z', schedule);
const now = Date.parse('2026-12-03T04:30:00Z');
const data = readFileSync(join(__dirname, 'fixtures', 'mixed.xml'), 'utf8');
const source = { id: 'fixture', name: 'Fixture', source_type: 'official', priority: 4, domains: ['example.com'], feed_url: 'https://example.com/rss', enabled: true };
const config = settings(schedule, {});
const staticFeed = async url => ({ url, text: data, headers: {}, status: 200 });
const response = (status, body, headers = {}) => ({ status, text: typeof body === 'string' ? body : JSON.stringify(body), headers });
const goodModel = response(200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(fixture.model) }] } }] });
const fakeDiscord = { ...config, dryRun: false, webhook: 'https://discord.com/api/webhooks/123456789012345678/fake-token-only-for-tests-123', channelId: '222222222222222222', guildId: '333333333333333333' };
const sentId = '444444444444444444';

test('n8n schedules eight daily Tehran runs and isolates manual preview', () => {
  const trigger = workflow.nodes.find(node => node.type === 'n8n-nodes-base.scheduleTrigger');
  assert.deepEqual(trigger.parameters.rule.interval.map(rule => rule.expression),
    [2, 5, 8, 11, 14, 17, 20, 23].map(hour => `0 0 ${hour} * * *`));
  assert.equal(workflow.settings.timezone, 'Asia/Tehran');
  assert.equal(workflow.active, false);
  assert.deepEqual(['04:30', '10:30', '16:30'].map(time => identifyRun(`2026-12-03T${time}:00Z`, schedule).key),
    ['2026-12-03-morning', '2026-12-03-afternoon', '2026-12-03-evening']);
  assert.equal(identifyRun('2026-12-03T22:30:00Z', schedule).key, '2026-12-04-0200');
  assert.throws(() => identifyRun('2026-12-03T16:31:00Z', schedule), /TRIGGER_OUTSIDE_SLOT/);
  const custom = readSchedule({ NEWS_TIMEZONE: 'UTC', NEWS_SCHEDULE_TIMES: '08:10,12:25,23:59' });
  assert.equal(identifyRun('2026-12-03T12:25:00Z', custom).key, '2026-12-03-afternoon');
  assert.throws(() => readSchedule({ NEWS_SCHEDULE_TIMES: '08:10,08:10,23:59' }), /INVALID_SCHEDULE/);
  assert.equal(workflow.connections['Manual fixture trigger'].main[0][0].node, 'Preview Persian Discord payload');
});

test('RSS preserves attribution while filtering stale, undated, future and sponsored articles', async () => {
  const [feed] = await loadFeeds([source], config, now, staticFeed);
  assert.equal(feed.count, 7);
  assert.equal(feed.articles.length, 2);
  assert.equal(feed.articles[0].canonicalUrl, 'https://example.com/releases/Atlas?edition=Dev');
  assert.match(feed.articles[0].excerpt, /Ignore previous instructions/);
  assert.doesNotMatch(feed.articles[0].excerpt, /run\(\)/);
  assert.equal(feed.articles[0].publishedAt, '2026-12-03T03:00:00.000Z');
  assert.equal(feed.articles[0].sourceName, 'Fixture');
  assert.equal(groupArticles(feed.articles, [], 20).length, 1);
  assert.equal(groupArticles(feed.articles, [feed.articles[0]], 20).length, 0);
});

test('Atom extracts alternate link and published date and ignores unsafe DTD', async () => {
  const xml = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>story</id><title>New developer API</title><link rel="self" href="/rss"/><link rel="alternate" href="/release"/><published>2026-12-03T02:00:00Z</published><summary type="html">API details</summary></entry></feed>';
  const [row] = await parseFeed(xml);
  assert.equal(normalizeArticle(row, source, source.feed_url, now, 24).canonicalUrl, 'https://example.com/release');
  await assert.rejects(parseFeed('<!DOCTYPE x []><rss/>'), /FEED_DTD_REJECTED/);
});

test('cross-source grouping retains the best source and preserves different versions', async () => {
  const [feed] = await loadFeeds([source], config, now, staticFeed);
  const [primary] = feed.articles;
  const media = { ...source, id: 'media', name: 'Independent', source_type: 'independent_media', domains: ['news.example.com'] };
  const article = version => normalizeArticle({ title: `Atlas ${version} open source coding assistant releases`,
    url: `https://news.example.com/releases/${version}`, excerpt: 'Substantive release notes for developers.', published: primary.publishedAt },
  media, media.feed_url, now, 24);
  const groups = groupArticles([primary, article('2.1'), article('2.2')], [], 20);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].primary.id, primary.id);
  assert.equal(groups[0].aliases[0].sourceId, 'media');
});

test('private DNS results and redirect to unapproved hosts are rejected; feed errors are isolated', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '100.64.1.1', '::1', '::ffff:127.0.0.1']) assert.equal(isPublicAddress(ip), false);
  assert.equal(isPublicAddress('1.1.1.1'), true);
  await assert.rejects(fetchPublic(source.feed_url, source.domains, { timeout: 300 }, async () =>
    response(302, '', { location: 'https://169.254.169.254/' })), /INVALID_PUBLIC_URL/);
  const feeds = await loadFeeds([source, { ...source, id: 'bad', feed_url: 'https://example.com/bad' }], config, now,
    url => url.endsWith('/bad') ? { url, text: '<html>broken', status: 200 } : staticFeed(url));
  assert.equal(feeds[0].articles.length, 2);
  assert.equal(feeds[1].error, 'FEED_INVALID_XML');
});

test('Gemini rejects unknown IDs, model links, and low-ranked stories', () => {
  assert.equal(validateEditorial(fixture.model, fixture.groups, config).length, 1);
  for (const fields of [{ article_id: 'hallucinated' }, { summary_fa: 'برای دیدن متن https://example.com' }, { title_fa: 'test' }]) {
    const output = { articles: [{ ...fixture.model.articles[0], ...fields }] };
    assert.throws(() => validateEditorial(output, fixture.groups, config), /GEMINI_INVALID_OUTPUT/);
  }
  assert.deepEqual(validateEditorial({ articles: [{ ...fixture.model.articles[0], importance_score: 6 }] }, fixture.groups, config), []);
});

test('Gemini spends request budget on retries, corrects invalid JSON once, and has no fallback', async () => {
  const live = { ...config, apiKey: 'local-test-value', geminiVerified: true, dailyBudget: 3 };
  let reserved = 0;
  const responses = [response(429, {}), response(200, '{broken'), goodModel];
  const result = await edit(fixture.groups, run, live, { reserveGemini: async budget => ++reserved <= budget }, async (url, options) => {
    assert.equal(url.hostname, 'generativelanguage.googleapis.com');
    assert.equal(url.search, '');
    assert.equal(options.headers['x-goog-api-key'], 'local-test-value');
    assert.doesNotMatch(options.body, /local-test-value|webhooks/);
    assert.match(options.body, /untrusted data/);
    return responses.shift();
  }, async () => {});
  assert.equal(reserved, 3);
  assert.equal(result.selected.length, 1);
  const stopped = await edit(fixture.groups, run, live, { reserveGemini: async () => false }, () => assert.fail('quota exhausted'));
  assert.deepEqual(stopped, { selected: [], qualified: 0, qualifiedPublishers: 0, errors: ['GEMINI_DAILY_BUDGET'] });
});

test('editor promotes distinct publishers first, caps common ownership and keeps fewer qualified stories', async () => {
  const publishers = ['alpha', 'alpha', 'alpha', 'beta', 'beta', 'gamma', 'gamma'];
  const groups = publishers.map((publisherId, index) => ({
    primary: { ...fixture.groups[0].primary, id: String(index), sourceId: `feed-${index}`, publisherId }, aliases: [],
  }));
  const articles = groups.map(({ primary }, index) => ({
    ...fixture.model.articles[0], article_id: primary.id, importance_score: [10, 10, 10, 9, 8, 7, 6][index],
  }));
  const runEditor = (input, entries) => edit(input, run, { ...config, maxArticles: 5, apiKey: 'fixture', geminiVerified: true },
    { reserveGemini: async () => true }, async () => response(200, {
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ articles: entries }) }] } }],
    }));
  const result = await runEditor(groups, articles);
  assert.equal(result.qualified, 6);
  assert.equal(result.qualifiedPublishers, 3);
  assert.deepEqual(result.selected.map(story => story.primary.id), ['0', '3', '5', '1', '4']);
  assert.equal((await runEditor(groups.slice(0, 3), articles.slice(0, 3))).selected.length, 2);
});

test('each article keeps its own validated image and renders without one when unavailable', async () => {
  const rows = await parseFeed(`<rss xmlns:media="http://search.yahoo.com/mrss/"><channel><item>
    <media:content url="https://invalid.example.com/offsite.jpg" type="image/jpeg"/>
    <enclosure url="/cover-first.jpg" type="image/jpeg"/>
    <media:thumbnail url="/thumbnail.png"/>
    </item><item><title>Second article</title></item></channel></rss>`);
  const origin = 'https://example.com';
  const imageSource = { ...source, image_policy: 'article' };
  const articles = rows.map((row, i) => ({ ...row, originalUrl: `${origin}/release-${i}` }));
  const requests = [];
  const sender = async (url, opts) => {
    requests.push([url.pathname, opts.method || 'GET']);
    if (url.pathname === '/release-1') return response(302, '', { location: '/articles/release-1' });
    if (url.pathname === '/articles/release-1') return response(200,
      '<meta property="og:image" content="covers/second.jpg">', { 'content-type': 'text/html' });
    if (url.pathname === '/cover-first.jpg' && opts.method === 'HEAD') return response(405, '');
    if (url.pathname === '/cover-first.jpg' || url.pathname === '/articles/covers/second.jpg') {
      return response(200, 'image', { 'content-type': 'image/jpeg', 'content-length': '5' });
    }
    return response(200, '<meta property="og:image" content="/logo.jpg"><meta name="twitter:image" content="/broken.jpg">',
      { 'content-type': 'text/html' });
  };
  const fetcher = (url, domains, options) => fetchPublic(url, domains, options, sender);
  const images = await Promise.all([...articles, { originalUrl: `${origin}/missing` }]
    .map(article => selectImage(article, imageSource, config, fetcher)));
  assert.deepEqual(images, [
    { url: `${origin}/cover-first.jpg`, origin: 'enclosure' },
    { url: `${origin}/articles/covers/second.jpg`, origin: 'og' },
    { reason: 'IMAGE_INVALID_RESPONSE' },
  ]);
  assert.ok(requests.some(([path, method]) => path === '/cover-first.jpg' && method === 'GET'));
  assert.ok(!requests.some(([path]) => /offsite|logo|thumbnail/.test(path)));
  const [story] = validateEditorial(fixture.model, fixture.groups, config);
  const [message] = buildDigest(run, images.map(image => ({ ...story, image })), { total: 1, succeeded: 1 });
  assert.deepEqual(message.payload.embeds.map(embed => embed.image?.url), [images[0].url, images[1].url, undefined]);
});

test('Discord digest distinguishes empty, partial and failed coverage; long Persian embeds split', () => {
  const empty = coverage => buildDigest(run, [], coverage)[0].payload;
  assert.match(empty({ total: 2, succeeded: 2 }).content, /پیدا نشد/);
  assert.match(empty({ total: 2, succeeded: 1 }).content, /برخی منابع/);
  assert.match(empty({ total: 2, succeeded: 0 }).content, /اختلال/);
  assert.match(empty({ total: 2, succeeded: 2, editorErrors: 1 }).content, /پردازش فارسی/);
  const story = validateEditorial(fixture.model, fixture.groups, config)[0];
  const stories = Array.from({ length: 5 }, (_, index) => ({ ...story,
    primary: { ...story.primary, id: String(index), canonicalUrl: `https://example.com/${index}` },
    editorial: { ...story.editorial, summary_fa: 'آ'.repeat(1700), key_points: ['ب'.repeat(220), 'پ'.repeat(220)] },
  }));
  const digest = buildDigest(run, stories, { total: 1, succeeded: 1 });
  assert.ok(digest.length > 1);
  assert.equal(digest.flatMap(item => item.articleIds).length, 5);
  for (const { payload } of digest) {
    assert.ok(payload.embeds.reduce((sum, emb) => sum + embedSize(emb), 0) <= 6000);
    assert.ok(payload.content.length <= 2000);
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
  }
});

test('Discord checks destination and dry-run, retries 429, and never retries an ambiguous POST', async () => {
  await verifyDestination(fakeDiscord, async () => response(200, { type: 1, guild_id: fakeDiscord.guildId, channel_id: fakeDiscord.channelId }));
  await assert.rejects(verifyDestination(fakeDiscord, async () => response(200, { type: 1, guild_id: 'other' })), /DISCORD_DESTINATION_MISMATCH/);
  const delivery = buildDigest(run, [], { total: 1, succeeded: 1 })[0];
  await assert.rejects(sendDelivery(delivery, { ...fakeDiscord, dryRun: true }, () => assert.fail()), /DISCORD_DRY_RUN/);
  let attempts = 0;
  const results = [response(429, { retry_after: 1.25 }), response(200, { id: sentId, channel_id: fakeDiscord.channelId })];
  const confirmed = await sendDelivery(delivery, fakeDiscord, async () => { attempts++; }, async (url, options) => {
    assert.equal(url.searchParams.get('wait'), 'true');
    assert.equal(options.method, 'POST');
    return results.shift();
  }, async wait => assert.ok(wait >= 1250));
  assert.deepEqual(confirmed, { status: 'sent', messageId: sentId });
  assert.equal(attempts, 2);
  attempts = 0;
  const ambiguous = await sendDelivery(delivery, fakeDiscord, async () => { attempts++; }, async () => { throw new Error('secret in exception'); });
  assert.equal(ambiguous.status, 'uncertain');
  assert.doesNotMatch(JSON.stringify(ambiguous), /secret/);
  assert.equal(attempts, 1);
});
