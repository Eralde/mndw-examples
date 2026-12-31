import {existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const WAIT_MS = 5000;
// How long a test waits for the plugin to do something; only a failing test ever waits this long.
const PATIENCE_MS = 15_000;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const need = (name) => {
  const value = process.env[name];

  if (value === undefined || value === '') {
    throw new Error(`${name} is not set: run this through \`pnpm test-backend\` (test/backend/run.js)`);
  }

  return value;
};

let socket = null;

/** Talks to another host than the one `mndw test-backend` started (see host.js). */
export const useSocket = (path) => {
  socket = path;
};

export const socketPath = () => socket ?? need('MNDW_TEST_BACKEND_SOCKET');

// The staged plugin's `stub/` folder: what the stub notify.sh records and answers from (see stub-notify.sh).
const stubDir = () => path.join(need('NOTIFY_STAGE'), 'stub');

const request = (method, requestPath, body) =>
  new Promise((resolve, reject) => {
    const headers = body === undefined ? {} : {'content-type': 'application/json'};
    const call = http.request(
      {socketPath: socketPath(), path: requestPath, method, headers, agent: false},
      (answer) => {
        const chunks = [];

        answer.on('data', (chunk) => chunks.push(chunk));
        answer.on('end', () => resolve({status: answer.statusCode, text: Buffer.concat(chunks).toString('utf8')}));
      },
    );

    call.setTimeout(WAIT_MS, () => call.destroy(new Error(`${method} ${requestPath} timed out`)));
    call.on('error', reject);
    call.end(body === undefined ? undefined : JSON.stringify(body));
  });

/** One call to the plugin: `{status, body}` with the body parsed. */
export const call = async (method, requestPath, body) => {
  const answer = await request(method, requestPath, body);

  return {status: answer.status, body: answer.text === '' ? null : JSON.parse(answer.text)};
};

export const readState = async () => {
  const answer = await call('GET', '/state');

  if (answer.status !== 200) {
    throw new Error(`GET /state answered HTTP ${answer.status}: ${JSON.stringify(answer.body)}`);
  }

  return answer.body;
};

/** Saves a channel and fails the test when the plugin refuses. */
export const saveChannel = async (id, values) => {
  const answer = await call('POST', '/channel/save', {id, ...values});

  if (answer.status !== 200) {
    throw new Error(`saving ${id} answered HTTP ${answer.status}: ${JSON.stringify(answer.body)}`);
  }

  return answer.body;
};

export const TELEGRAM = {
  enabled: true,
  chat: '4242',
  api: 'https://telegram.test',
  secrets: {token: '123456:SECRET_telegram_token'},
};

export const NTFY = {
  enabled: true,
  server: 'https://ntfy.test',
  priority: 4,
  secrets: {topic: 'secret-topic-name', token: 'tk_secret_access_token'},
};

export const WEBHOOK = {
  enabled: true,
  label: 'device',
  secrets: {url: 'https://hook.test/secret/path', header: 'X-Key: secret-header-value'},
};

/** Moves the test host's clock forward; timers due by then fire before the answer. */
export const advanceClock = async (advanceMs) => {
  const answer = await request('POST', '/_mndw/test/clock', {advanceMs});

  if (answer.status !== 200) {
    throw new Error(`the clock step answered HTTP ${answer.status}: ${answer.text}`);
  }

  return JSON.parse(answer.text).nowMs;
};

export const seconds = (count) => count * 1000;

/**
 * Moves the clock forward until `ready()` is true, and looks after each move. The plugin arms its waits when it has dealt
 * with what came before, so a jump over the whole time can land before that and leave the timer a whole delay late.
 * `jumpMs` is a first jump, for a test that needs the time to pass at once (the age of a message, say); the rest is moved
 * in steps of `stepMs`, `upToMs` in all and one step more, so a timer that was armed late is reached by a small step.
 * When the clock is where it should be, the plugin gets some real time to answer.
 */
export const advanceUntil = async (what, ready, {upToMs, stepMs = 1000, jumpMs = 0} = {}) => {
  let moved = 0;

  while (!(await ready())) {
    if (moved >= upToMs + stepMs) {
      break;
    }

    const move = moved === 0 && jumpMs > 0 ? jumpMs : stepMs;

    await advanceClock(move);
    moved += move;

    for (let look = 0; look < 4 && !(await ready()); look += 1) {
      await sleep(25);
    }
  }

  return waitUntil(what, async () => ready(), Boolean, 10_000);
};

/** Polls `read` until `accept` takes its value; throws with `what` after `timeoutMs`. */
export const waitUntil = async (what, read, accept, timeoutMs = PATIENCE_MS) => {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const value = await read();

    if (accept(value)) {
      return value;
    }

    if (Date.now() >= deadline) {
      throw new Error(`${what}: not reached within ${timeoutMs} ms (last: ${JSON.stringify(value)})`);
    }

    await sleep(20);
  }
};

/** What the stub notify.sh was given, and what it answers. */
export const stub = {
  count: () => {
    const file = path.join(stubDir(), 'count');

    return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
  },

  /** The n-th send (from 1): `{url, body, type, rc, argv}`, with the body parsed when it is JSON. */
  sent: (n) => {
    const dir = path.join(stubDir(), 'calls', String(n));
    const read = (name) => readFileSync(path.join(dir, name), 'utf8');

    return {url: read('url'), body: JSON.parse(read('body')), type: read('type'), rc: read('rc'), argv: read('argv')};
  },

  /** Every send so far. */
  all: () => Array.from({length: stub.count()}, (_, index) => stub.sent(index + 1)),

  /** How the n-th send (or every other one, with `'default'`) goes: `{exit, http, body}`. */
  reply: (n, {exit = 0, http = '', body = '', held = false}) => {
    mkdirSync(path.join(stubDir(), 'replies'), {recursive: true});
    writeFileSync(path.join(stubDir(), 'replies', String(n)), `${held ? 'held\n' : ''}${exit}\n${http}\n${body}`);
  },

  /** Lets the sends that were answered with `held` go on. */
  release: () => writeFileSync(path.join(stubDir(), 'release'), ''),

  /** Forgets every send and answer, as a new test starts. */
  reset: () => {
    rmSync(stubDir(), {recursive: true, force: true});
    mkdirSync(stubDir(), {recursive: true});

    if (process.env.NOTIFY_LOG !== undefined) {
      writeFileSync(process.env.NOTIFY_LOG, '');
    }
  },

  /** What `notify.sh facts` prints. */
  facts: (text) => writeFileSync(path.join(stubDir(), 'facts'), text),

  /** Waits until the stub has been called `n` times, and returns the sends. */
  waitFor: async (n) => {
    await waitUntil(`${n} sends`, async () => stub.count(), (count) => count >= n);

    return stub.all();
  },

  /** The names of the documents the plugin keeps. */
  files: () => (existsSync(stubDir()) ? readdirSync(stubDir()) : []),
};

let eventNumber = 0;

/** The id of the n-th event of a test: 26 characters, in the order they were made, as the daemon's ids are. */
export const eventId = (n = ++eventNumber) => `01J${String(n).padStart(23, '0')}`;

/**
 * The event service of mndw as the stub in stub-events.lua plays it. `send` makes one event whose time is `ago`
 * seconds before the device's clock now, puts it on the stream and returns it.
 */
export const bus = {
  send: async (topic, payload = {}, {id = eventId(), ago = 0} = {}) => {
    const event = {id, ts: ((await readState()).now - ago) * 1000, topic, source: 'internal', payload};

    await call('POST', '/test/bus/push', {items: [{event}]});

    return event;
  },

  /** Things that are not events: `{resync: true}` or `{closed: true}`. */
  push: (...items) => call('POST', '/test/bus/push', {items}),

  /** The next subscribes are refused with these codes. */
  refuse: (...codes) => call('POST', '/test/bus/refuse', {codes}),

  /** What the plugin asked of the bus: `{subscriptions: [{topics, after}]}`. */
  calls: async () => (await call('GET', '/test/bus/calls')).body,

  /** An event as the daemon would have made it, not yet on the stream (for the ring that a test seeds, and for repeats). */
  make: async (topic, payload = {}, {id = eventId(), ago = 0} = {}) => ({
    id,
    ts: ((await readState()).now - ago) * 1000,
    topic,
    source: 'internal',
    payload,
  }),
};

/** The error text the plugin wrote to its log. The test host's stderr is the log. */
export const logOf = () => {
  const file = process.env.NOTIFY_LOG;

  return file !== undefined && existsSync(file) ? readFileSync(file, 'utf8') : '';
};

const WIRE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../wire');

const sorted = (value) => {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }

  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
  }

  return value;
};

/**
 * What the plugin answered, recorded for the page's tests: the page decodes these files, so a change of the backend's
 * answer breaks one side or the other. `UPDATE_GOLDEN=1` writes the files; without it the answer must equal the file.
 */
export const golden = (name, answer) => {
  const file = path.join(WIRE, `${name}.golden.json`);
  const text = `${JSON.stringify(sorted(answer), null, 2)}\n`;

  if (process.env.UPDATE_GOLDEN === '1') {
    mkdirSync(WIRE, {recursive: true});
    writeFileSync(file, text);

    return;
  }

  if (!existsSync(file)) {
    throw new Error(`no recorded answer ${file}: run with UPDATE_GOLDEN=1`);
  }

  if (readFileSync(file, 'utf8') !== text) {
    throw new Error(`${name} differs from ${file}:\n${text}`);
  }
};
