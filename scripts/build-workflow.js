const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { readSchedule } = require('../src/settings');

const root = join(__dirname, '..');
const schedule = readSchedule();
const intervals = schedule.times.map(time => {
  const [hour, minute] = time.split(':').map(Number);
  return { field: 'cronExpression', expression: `0 ${minute} ${hour} * * *` };
});

const scheduled = 'Scheduled news slots';
const run = 'Prepare and publish digest';
const manual = 'Manual fixture trigger';
const preview = 'Preview Persian Discord payload';
const node = (name, type, typeVersion, id, position, parameters = {}) => ({
  name, type: `n8n-nodes-base.${type}`, typeVersion, id, position, parameters,
});
const edge = target => ({ main: [[{ node: target, type: 'main', index: 0 }]] });
const workflow = {
  id: 'rondNewsWorkflow', name: 'Rond-Bazzar | Persian Tech News', active: false,
  settings: { timezone: schedule.timezone, executionOrder: 'v1', executionTimeout: 660, saveManualExecutions: true },
  nodes: [
    node(manual, 'manualTrigger', 1, '64e3aebb-00cb-4103-ad41-c24818e37adb', [0, 230]),
    node(preview, 'code', 2, 'f0e3c801-c427-4113-9efa-b8aaf7950070', [270, 230], {
      jsCode: "const { previewFixture } = require('@rond-bazzar/news');\nreturn [{ json: previewFixture() }];",
    }),
    node(scheduled, 'scheduleTrigger', 1.2, '7fdbc415-b7f0-440c-9bf8-fcb43a37ab32', [0, 0], { rule: { interval: intervals } }),
    node(run, 'code', 2, '31973416-a771-43ab-b488-db94a953b5ef', [270, 0], {
      jsCode: `const { previewFixture, runScheduled } = require('@rond-bazzar/news');\nif ($execution.mode !== 'production') return [{ json: previewFixture() }];\nconst timestamp = $input.first().json.timestamp;\nconst schedule = ${JSON.stringify(schedule)};\nreturn [{ json: await runScheduled(timestamp, schedule) }];`,
    }),
  ],
  connections: { [scheduled]: edge(run), [manual]: edge(preview) },
};

mkdirSync(join(root, 'workflows'), { recursive: true });
writeFileSync(join(root, 'workflows', 'news-bot.workflow.json'), `${JSON.stringify(workflow, null, 2)}\n`);
