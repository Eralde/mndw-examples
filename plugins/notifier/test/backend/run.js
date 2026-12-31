// Runs every backend scenario file under `mndw test-backend`, one test host per file. Each run gets a staged copy of
// the plugin whose notify.sh is the stub (stub-notify.sh), so the sending is scripted and no network is needed. It
// needs a mndwd binary (`MNDW_DAEMON_BINARY`, or the one that ships with the CLI) and binds a Unix socket.
//
// The host's standard error, which carries the plugin's log, goes to a file whose path the tests read as NOTIFY_LOG.
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TIMEOUT_MS = 60_000;

// The routes the bus stub answers on (stub-events.lua). Only the staged copy has them.
const BUS_ROUTES = [
  ['bus-push', 'POST', 'test/bus/push'],
  ['bus-refuse', 'POST', 'test/bus/refuse'],
  ['bus-calls', 'GET', 'test/bus/calls'],
  ['bus-reset', 'POST', 'test/bus/reset'],
  ['store-race-start', 'POST', 'test/store/race'],
  ['store-race-read', 'GET', 'test/store/race'],
  ['store-stale-step', 'POST', 'test/store/stale'],
  ['enqueue', 'POST', 'test/enqueue'],
  ['fault', 'POST', 'test/fault'],
  ['fault-read', 'GET', 'test/fault'],
  ['store-stale-read', 'GET', 'test/store/stale'],
];

const addBusRoutes = (manifestPath) => {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  for (const [id, method, route] of BUS_ROUTES) {
    manifest.backend.routes.push({id, transport: 'http', method, path: route, access: 'session', maxBodyBytes: 65536});
  }

  // The test host of mndw 0.8 knows neither the event capability, nor the event service, nor the icon of a manifest, so
  // the staged manifest has none of them; stub-events.lua stands in for the service.
  manifest.capabilities = manifest.capabilities.filter((capability) => !capability.startsWith('events:'));
  delete manifest.backend.hostServices.events;
  delete manifest.icon;

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
};

/** The plugin as the test host sees it: the manifest, the Lua files, and the stub in place of notify.sh. */
export const stagePlugin = (parent, {unit = false} = {}) => {
  const stage = mkdtempSync(path.join(parent, 'stage-'));

  mkdirSync(path.join(stage, 'backend'));
  mkdirSync(path.join(stage, 'stub'));
  // The CLI reads the manifest like a build does, which wants the page's source entry and catalogs to exist.
  mkdirSync(path.join(stage, 'src'));
  writeFileSync(path.join(stage, 'src/index.ts'), '');
  cpSync(path.join(PLUGIN_DIR, 'i18n'), path.join(stage, 'i18n'), {recursive: true});
  copyFileSync(path.join(PLUGIN_DIR, 'manifest.json'), path.join(stage, 'manifest.json'));
  addBusRoutes(path.join(stage, 'manifest.json'));

  for (const name of readdirSync(path.join(PLUGIN_DIR, 'backend'))) {
    if (name.endsWith('.lua')) {
      copyFileSync(path.join(PLUGIN_DIR, 'backend', name), path.join(stage, 'backend', name));
    }
  }

  // The unit run swaps the page's routes for one that reports the checks of the pure modules.
  if (unit) {
    copyFileSync(path.join(PLUGIN_DIR, 'test/backend/unit/manifest.json'), path.join(stage, 'manifest.json'));
    copyFileSync(path.join(PLUGIN_DIR, 'test/backend/unit/main.lua'), path.join(stage, 'backend', 'main.lua'));
  }

  // The real host of mndw 0.8 has no event service: the stub is installed before the plugin's own code runs.
  if (!unit) {
    copyFileSync(path.join(PLUGIN_DIR, 'test/backend/stub-events.lua'), path.join(stage, 'backend', 'stub_events.lua'));
    writeFileSync(
      path.join(stage, 'backend', 'main.lua'),
      `require("stub_events")\n${readFileSync(path.join(stage, 'backend', 'main.lua'), 'utf8')}`,
    );
  }

  const stub = path.join(stage, 'backend', 'notify.sh');

  copyFileSync(path.join(PLUGIN_DIR, 'test/backend/stub-notify.sh'), stub);
  chmodSync(stub, 0o755);

  return stage;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const only = process.argv.slice(2);
  const files = readdirSync(path.join(PLUGIN_DIR, 'test/backend'))
    .filter((name) => name.endsWith('.scenario.js') || name.endsWith('.host.js'))
    .filter((name) => only.length === 0 || only.some((part) => name.includes(part)))
    .sort();
  let failed = 0;

  for (const file of files) {
    console.log(`# ${file}`);

    const work = mkdtempSync(path.join(tmpdir(), 'notifier-test-'));
    const stage = stagePlugin(work, {unit: file.startsWith('unit.')});
    const log = path.join(work, 'host.log');
    const logFd = openSync(log, 'w');
    const env = {...process.env, NOTIFY_STAGE: stage, NOTIFY_LOG: log};
    // A `.host.js` file starts the host itself, on a data folder of its own (see host.js).
    const [command, ...args] = file.endsWith('.host.js')
      ? [process.execPath, '--test', path.join(PLUGIN_DIR, 'test/backend', file)]
      : [
        process.env.MNDW_CLI ?? 'mndw',
        'test-backend',
        stage,
        '--scenario',
        path.join(PLUGIN_DIR, 'test/scenarios/idle.json'),
        '--',
        process.execPath,
        '--test',
        path.join(PLUGIN_DIR, 'test/backend', file),
      ];
    const result = spawnSync(command, args, {
      stdio: ['ignore', 'inherit', logFd],
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      env,
    });

    closeSync(logFd);

    if (result.status !== 0) {
      console.error(`${file}: failed (${result.error?.message ?? `exit ${result.status ?? result.signal}`})`);
      failed += 1;
    }

    rmSync(work, {recursive: true, force: true});
  }

  console.log(failed === 0 ? `all ${files.length} runs passed` : `${failed} of ${files.length} runs failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}
