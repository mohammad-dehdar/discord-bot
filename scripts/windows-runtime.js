const { spawn, spawnSync } = require('node:child_process');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseEnv } = require('node:util');
const { readSchedule, settings, safeError } = require('../src/settings');

const root = resolve(__dirname, '..');
const data = join(root, '.n8n-local');
const editorPort = 5688;
const brokerUrl = 'http://127.0.0.1:15679';

function configuration() {
  const config = parseEnv(readFileSync(join(root, '.env'), 'utf8'));
  const database = new URL(config.NEWS_DATABASE_URL);
  if (database.hostname === 'db') {
    database.hostname = '127.0.0.1';
    database.port = '55432';
  }
  return { ...config, NEWS_DATABASE_URL: database.href, NEWS_CONFIG_DIR: join(root, 'config') };
}

function runtime(config) {
  const installation = join(process.env.APPDATA, 'npm', 'node_modules', 'n8n');
  const version = JSON.parse(readFileSync(join(installation, 'package.json'), 'utf8')).version;
  if (version !== '2.27.4') throw new Error('WINDOWS_N8N_VERSION_MISMATCH');
  const moduleDirectory = join(data, 'modules', '@rond-bazzar', 'news');
  mkdirSync(moduleDirectory, { recursive: true });
  writeFileSync(join(moduleDirectory, 'index.js'), `module.exports = require(${JSON.stringify(join(root, 'src'))});\n`);
  const base = {
    ...process.env,
    GENERIC_TIMEZONE: config.NEWS_TIMEZONE || 'Asia/Tehran',
    N8N_RUNNERS_TASK_TIMEOUT: '600', N8N_RUNNERS_MAX_CONCURRENCY: '1',
    N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false', N8N_TEMPLATES_ENABLED: 'false',
  };
  const editorEnv = {
    ...base, N8N_USER_FOLDER: data, N8N_PORT: String(editorPort), N8N_LISTEN_ADDRESS: '127.0.0.1', N8N_HOST: 'localhost',
    N8N_RUNNERS_BROKER_PORT: '15679', N8N_RUNNERS_BROKER_LISTEN_ADDRESS: '127.0.0.1', N8N_RUNNERS_PATH: '/runners',
    N8N_RUNNERS_MODE: 'external', N8N_RUNNERS_AUTH_TOKEN: config.N8N_RUNNERS_AUTH_TOKEN,
    N8N_BLOCK_ENV_ACCESS_IN_NODE: 'true',
  };
  for (const name of Object.keys(config)) {
    if (/^(NEWS_|DISCORD_|GEMINI_|POSTGRES_|N8N_ENCRYPTION_KEY)/.test(name)) delete editorEnv[name];
  }
  return { installation, base, editorEnv };
}

async function waitForBroker() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try { if ((await fetch(`${brokerUrl}/healthz`, { signal: AbortSignal.timeout(1000) })).ok) return; } catch {}
    await delay(700);
  }
  throw new Error('WINDOWS_N8N_BROKER_UNAVAILABLE');
}

async function start(config, { installation, base, editorEnv }) {
  try {
    if ((await fetch(`${brokerUrl}/healthz`, { signal: AbortSignal.timeout(1000) })).ok) throw new Error('WINDOWS_N8N_ALREADY_RUNNING');
  } catch (error) {
    if (error.message === 'WINDOWS_N8N_ALREADY_RUNNING') throw error;
  }
  const editor = spawn(process.execPath, [join(installation, 'bin', 'n8n'), 'start'], {
    cwd: data, env: editorEnv, stdio: 'inherit', windowsHide: true,
  });
  let runner;
  const children = new Set([editor]);
  const stop = () => { for (const child of children) child.kill(); };
  let stopping = false;
  const stopRequested = () => { stopping = true; stop(); };
  const editorExit = new Promise((resolveExit, reject) => {
    editor.once('error', reject);
    editor.once('exit', code => resolveExit(code));
  });
  editorExit.catch(() => {});
  process.once('SIGINT', stopRequested);
  process.once('SIGTERM', stopRequested);
  try {
    await Promise.race([waitForBroker(), editorExit.then(() => { throw new Error('WINDOWS_N8N_EXITED'); })]);
    const response = await fetch(`${brokerUrl}/runners/auth`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: config.N8N_RUNNERS_AUTH_TOKEN }), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('WINDOWS_RUNNER_AUTH_FAILED');
    const body = await response.json();
    const grant = body.data ?? body;
    if (typeof grant?.token !== 'string') throw new Error('WINDOWS_RUNNER_NO_GRANT');
    const runnerEnv = {
      ...base, ...Object.fromEntries(Object.entries(config).filter(([name]) => /^(NEWS_|DISCORD_|GEMINI_)/.test(name))),
      NODE_PATH: join(data, 'modules'), NODE_FUNCTION_ALLOW_EXTERNAL: '@rond-bazzar/news', NODE_FUNCTION_ALLOW_BUILTIN: '',
      N8N_RUNNERS_TASK_BROKER_URI: brokerUrl, N8N_RUNNERS_GRANT_TOKEN: grant.token,
    };
    runner = spawn(process.execPath, ['--disallow-code-generation-from-strings', '--disable-proto=delete',
      join(installation, 'node_modules', '@n8n', 'task-runner', 'dist', 'start.js')],
    { cwd: data, env: runnerEnv, stdio: 'inherit', windowsHide: true });
    children.add(runner);
    await Promise.race([editorExit, new Promise((resolveExit, reject) => {
      runner.once('exit', resolveExit);
      runner.once('error', reject);
    })]);
    if (!stopping) throw new Error('WINDOWS_RUNTIME_CHILD_EXITED');
  } finally {
    stop();
    process.removeListener('SIGINT', stopRequested);
    process.removeListener('SIGTERM', stopRequested);
  }
}

async function main() {
  const command = process.argv[2];
  const config = configuration();
  if (command === 'preview') {
    const news = require('../src');
    const schedule = readSchedule(config);
    const result = await news.execute(new Date().toISOString(), schedule,
      { config: { ...settings(schedule, config), dryRun: true }, manual: true });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const { installation, editorEnv, base } = runtime(config);
  if (command === 'start') return start(config, { installation, editorEnv, base });
  const args = {
    import: ['import:workflow', `--input=${join(root, 'workflows', 'news-bot.workflow.json')}`],
    publish: ['publish:workflow', '--id=rondNewsWorkflow'],
  }[command];
  if (!args) throw new Error('USE_IMPORT_PREVIEW_START_OR_PUBLISH');
  const result = spawnSync(process.execPath, [join(installation, 'bin', 'n8n'), ...args], { cwd: data, env: editorEnv, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('WINDOWS_N8N_COMMAND_FAILED');
}

main().catch(error => {
  const code = /^[A-Z0-9_]+$/.test(error.message) ? error.message : safeError(error, 'WINDOWS_RUNTIME_ERROR');
  console.error(code);
  process.exitCode = 1;
});
