const { readSchedule, settings, safeError, NewsError } = require('../src/settings');
const news = require('../src');

async function main() {
  const [command, key, messageId] = process.argv.slice(2);
  const schedule = readSchedule();
  const config = settings(schedule);
  if (command === 'feeds') return news.verifyFeeds(config);
  if (command === 'model') return news.verifyModel(config);
  if (command === 'destination') {
    await news.verifyDestination(config);
    return { destinationVerified: true };
  }
  if (command === 'fixture') return news.previewFixture();
  if (command === 'preview') return news.execute(new Date().toISOString(), schedule, { config: { ...config, dryRun: true }, manual: true });
  if (command === 'reconcile') return news.reconcile(key, messageId, config);
  if (command === 'resume') {
    if (config.dryRun) throw new NewsError('NEWS_DRY_RUN');
    return news.runScheduled(key, schedule);
  }
  throw new NewsError('USE_FEEDS_MODEL_DESTINATION_FIXTURE_PREVIEW_RECONCILE_OR_RESUME');
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
  console.error(safeError(error, 'NEWS_COMMAND_ERROR'));
  process.exitCode = 1;
});
