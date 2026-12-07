const { identifyRun, readSchedule, localParts, settings, NewsError, safeError } = require('./settings');
const { validateSources, loadFeeds, groupArticles, enrich, publisher } = require('./articles');
const { selectImage } = require('./images');
const { edit, validateEditorial } = require('./editor');
const { buildDigest, destinationKey, verifyDestination, sendDelivery, confirmMessage } = require('./discord');
const { mapLimited, json } = require('./network');
const { withStore } = require('./store');
const fixture = require('../tests/fixtures/preview.json');

function previewFixture() {
  const run = { key: '2026-12-03-morning', day: '2026-12-03', slot: 'morning' };
  const selected = validateEditorial(fixture.model, fixture.groups, { threshold: 7, maxPoints: 3 });
  return { mode: 'fixture', runKey: run.key, payloads: buildDigest(run, selected, { total: 1, succeeded: 1 }).map(item => item.payload) };
}

function assertCurrentSlot(run, config, now) {
  const local = localParts(new Date(now), config.timezone);
  const active = identifyRun(new Date(now).toISOString(), config, true);
  if (local.time < config.times[0] || active.key !== run.key) throw new NewsError('SLOT_EXPIRED');
}

async function prepareDigest(run, config, store, dependencies, now) {
  const sources = validateSources(config.sources).filter(source => source.enabled);
  const feeds = await loadFeeds(sources, config, now, dependencies.fetcher);
  if (!config.dryRun) await store.recordFeeds(sources, feeds);
  const history = await store.history(config.retentionDays, run);
  const groups = groupArticles(feeds.flatMap(feed => feed.articles), history.articles, config.maxCandidates, history.lastRunAt);
  const sourcesById = new Map(sources.map(source => [source.id, source]));
  await mapLimited(groups, 3, group => enrich(group, sourcesById.get(group.primary.sourceId), config, dependencies.fetcher));
  const { selected, qualified, qualifiedPublishers, errors } = await edit(groups, run, config, store, dependencies.request, dependencies.sleep);
  await mapLimited(selected, 3, async story => {
    story.image = await selectImage(story.primary, sourcesById.get(story.primary.sourceId), config, dependencies.fetcher);
  });
  const images = {};
  const imageSkips = {};
  const publishers = Object.create(null);
  for (const story of selected) {
    const id = publisher(story.primary);
    publishers[id] = (publishers[id] || 0) + 1;
    const imageCounts = story.image.url ? images : imageSkips;
    const key = story.image.origin || story.image.reason;
    imageCounts[key] = (imageCounts[key] || 0) + 1;
  }
  const succeeded = feeds.filter(feed => !feed.error).length;
  const stats = {
    sourcesTotal: sources.length, sourcesSucceeded: succeeded,
    articlesFetched: feeds.reduce((sum, feed) => sum + feed.count, 0), articlesSelected: groups.length,
    qualified, qualifiedPublishers, publishers: { ...publishers }, images, imageSkips,
    sourceErrors: Object.fromEntries(feeds.filter(feed => feed.error).map(feed => [feed.id, feed.error])), editorErrors: errors,
  };
  if (!sources.length) stats.editorErrors.push('NO_ENABLED_SOURCES');
  const deliveries = buildDigest(run, selected, { total: sources.length, succeeded, editorErrors: errors.length });
  return { selected, deliveries, stats };
}

async function publish(run, deliveries, destination, config, store, dependencies) {
  let error;
  try {
    if (deliveries.some(delivery => delivery.destination !== destination)) throw new NewsError('DISCORD_OUTBOX_DESTINATION_CHANGED');
    if (deliveries.some(delivery => delivery.status !== 'sent')) await verifyDestination(config, dependencies.request);
    for (const delivery of deliveries) {
      if (delivery.status === 'sent') continue;
      if (['sending', 'uncertain'].includes(delivery.status)) break;
      if (delivery.retry_after && Date.parse(delivery.retry_after) > Date.now()) throw new NewsError('DISCORD_RETRY_LATER');
      const outcome = await sendDelivery(delivery, config, async () => {
        assertCurrentSlot(run, config, dependencies.now());
        await store.markAttempt(delivery);
      }, dependencies.request, dependencies.sleep);
      await store.finishDelivery(delivery, outcome);
      if (outcome.status !== 'sent') break;
    }
  } catch (failure) {
    error = safeError(failure, 'DISCORD_OR_STORAGE_ERROR');
    // A durable sending marker survives even if the database drops after Discord accepts the POST.
    await store.recoverInterrupted();
  }
  return store.finalize(run.key, error);
}

async function execute(timestamp, schedule, options = {}) {
  const config = options.config ?? settings(schedule);
  const openStore = options.openStore ?? withStore;
  const dependencies = { now: Date.now, ...options.dependencies };
  const run = identifyRun(timestamp, schedule, config.dryRun && options.manual === true);
  if (config.dryRun) {
    return openStore(config, async store => {
      const result = await prepareDigest(run, config, store, dependencies, dependencies.now());
      return { mode: 'dry-run', runKey: run.key, stats: result.stats, payloads: result.deliveries.map(item => item.payload) };
    });
  }
  assertCurrentSlot(run, config, dependencies.now());
  const destination = destinationKey(config);
  return openStore(config, async store => {
    await store.recoverInterrupted();
    await store.recordMissed(run, config);
    await store.closeExpired(run.scheduledAt, config.retentionDays);
    const record = await store.open(run);
    if (record.closed) return { mode: 'production', runKey: run.key, skipped: true, status: record.status };
    let deliveries = await store.deliveries(run.key);
    if (!deliveries.length) {
      const result = await prepareDigest(run, config, store, dependencies, dependencies.now());
      await store.prepare(run, result.deliveries, result.selected, result.stats, destination);
      deliveries = await store.deliveries(run.key);
    }
    return { mode: 'production', runKey: run.key, ...await publish(run, deliveries, destination, config, store, dependencies) };
  });
}

async function runScheduled(timestamp, schedule) {
  try {
    const result = await execute(timestamp, schedule);
    if (result.mode === 'production' && !result.skipped && (result.status === 'failed' || !result.closed)) {
      throw new NewsError(`RUN_${result.status.toUpperCase()}`);
    }
    return result;
  } catch (error) {
    throw new Error(safeError(error, 'NEWS_RUN_ERROR'));
  }
}

async function verifyFeeds(config = settings(readSchedule())) {
  const feeds = await loadFeeds(validateSources(config.sources), config, Date.now());
  return feeds.map(({ id, count, checkedUrl, newest, articles, error }) => ({
    id, count, checkedUrl, newest, eligible: articles.length, error,
    recent: Boolean(newest && Date.now() - Date.parse(newest) < 7 * 86400000),
  }));
}

async function verifyModel(config = settings(readSchedule())) {
  const { request } = require('./network');
  if (!config.apiKey) throw new NewsError('GEMINI_FREE_TIER_NOT_CONFIGURED');
  const response = await request(new URL(`https://generativelanguage.googleapis.com/v1beta/models/${config.model}`), {
    timeout: config.timeout, maxBytes: 64000, headers: { 'x-goog-api-key': config.apiKey },
  });
  if (response.status !== 200 || !json(response)?.supportedGenerationMethods?.includes('generateContent')) {
    throw new NewsError(`GEMINI_MODEL_CHECK_HTTP_${response.status}`);
  }
  return { model: config.model, generateContent: true };
}

async function reconcile(deliveryKey, messageId, config = settings(readSchedule())) {
  if (!/^\d{4}-\d{2}-\d{2}-(morning|afternoon|evening|(?:[01]\d|2[0-3])[0-5]\d)-[1-5]$/.test(deliveryKey)) throw new NewsError('INVALID_DELIVERY_KEY');
  return withStore(config, async store => {
    await store.recoverInterrupted();
    const key = deliveryKey.slice(0, -2);
    const delivery = (await store.deliveries(key)).find(row => row.delivery_key === deliveryKey);
    if (delivery?.status !== 'uncertain' || delivery.destination !== destinationKey(config)) throw new NewsError('DISCORD_INVALID_DELIVERY_STATE');
    const outcome = messageId === '--confirmed-absent' ? { status: 'failed', error: 'DISCORD_OPERATOR_CONFIRMED_ABSENT' } :
      await confirmMessage(delivery, messageId, config);
    await store.finishDelivery(delivery, outcome);
    return store.finalize(key);
  });
}

module.exports = { previewFixture, runScheduled, execute, verifyFeeds, verifyModel, verifyDestination, reconcile };
