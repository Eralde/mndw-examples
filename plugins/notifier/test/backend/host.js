// Starts the test host itself, the way `mndw test-backend` does, but on a data folder the test owns. The command
// gives every run a fresh data folder, so a restart with what the first run left (a full queue, the boot that was
// announced) can only be tested by keeping the folder here.
import {spawn} from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {sleep, useSocket} from './lib.js';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const READY_MS = 10_000;

/** The mndwd of `MNDW_DAEMON_BINARY`, or the one the installed CLI ships with. */
const daemonBinary = () => {
  if (process.env.MNDW_DAEMON_BINARY) {
    return process.env.MNDW_DAEMON_BINARY;
  }

  const cli = realpathSync(path.join(PLUGIN_DIR, 'node_modules/@mndw/cli'));
  const platform = `${process.platform}-${process.arch}`;
  const packaged = path.join(path.dirname(cli), `mndwd-${platform}`, 'bin', 'mndwd');

  if (!existsSync(packaged)) {
    throw new Error(`no mndwd at ${packaged}: set MNDW_DAEMON_BINARY`);
  }

  return packaged;
};

const connectable = (socketPath) =>
  new Promise((resolve) => {
    const probe = net.connect(socketPath);

    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });

/** A data folder; `seed` is the documents to leave in it, by file name. */
export const dataFolder = (seed = {}) => {
  const data = mkdtempSync(path.join(tmpdir(), 'd-'));

  for (const [name, value] of Object.entries(seed)) {
    writeFileSync(path.join(data, name), JSON.stringify(value));
  }

  return data;
};

export const documents = (data) => readdirSync(data).sort();

export const readDocument = (data, name) => JSON.parse(readFileSync(path.join(data, name), 'utf8'));

export const removeFolder = (data) => rmSync(data, {recursive: true, force: true});

/** Starts the plugin on `data` and points the test helpers at it. `stop()` ends it. */
export const startHost = async (data) => {
  const stage = process.env.NOTIFY_STAGE;
  const runtime = mkdtempSync(path.join(tmpdir(), 'r-'));
  const socketPath = path.join(runtime, 'b.sock');

  mkdirSync(path.join(stage, 'stub'), {recursive: true});

  // The host's standard error is the plugin's log, which the tests read.
  const logFd = openSync(process.env.NOTIFY_LOG, 'a');

  const child = spawn(
    daemonBinary(),
    [
      'backend',
      'host',
      '--test',
      path.join(PLUGIN_DIR, 'test/scenarios/idle.json'),
      '--manifest',
      path.join(stage, 'manifest.json'),
      '--lua',
      path.join(stage, 'backend/main.lua'),
    ],
    {
      env: {
        ...process.env,
        MNDW_BACKEND_SOCKET: socketPath,
        MNDW_BACKEND_PROTOCOL: '1',
        MNDW_PLUGIN_ID: 'notifier',
        MNDW_PLUGIN_DIR: stage,
        MNDW_PLUGIN_DATA_DIR: data,
        MNDW_PLUGIN_RUNTIME_DIR: runtime,
      },
      stdio: ['pipe', 'inherit', logFd],
    },
  );

  closeSync(logFd);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const deadline = Date.now() + READY_MS;

  while (!(await connectable(socketPath))) {
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('the test host did not start');
    }

    await sleep(50);
  }

  useSocket(socketPath);

  return {
    stop: async () => {
      // The host ends when its standard input does.
      child.stdin.end();

      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGKILL');
      }, 5000);

      await exited;
      clearTimeout(timer);
      rmSync(runtime, {recursive: true, force: true});

      // `killed` says that the host did not stop by itself.
      return {killed};
    },
  };
};
