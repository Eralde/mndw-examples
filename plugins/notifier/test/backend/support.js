// What the host tests share: the plugin started on a data folder a test seeded, with the fake clock at the epoch. A
// seeded message has a time before the epoch (`at` below zero), as one that waited before the restart would.
import {advanceClock, logOf, readState, seconds, sleep, stub, waitUntil} from './lib.js';
import {dataFolder, documents, readDocument, removeFolder, startHost} from './host.js';

export const TOKEN = '123456:SECRET_telegram_token';

export const channelSettings = {
  telegram: {enabled: true, api: 'https://telegram.test', chat: '4242', proxy: ''},
  ntfy: {enabled: true, server: 'https://ntfy.test', priority: 3, proxy: ''},
};

const SEED_SECRETS = {telegram: {token: TOKEN}, ntfy: {topic: 'secret-topic-name'}};

export const message = (text, at = -60) => ({text, at});

/** Documents for a device with Telegram on, and whatever else the test adds. `kinds` is what the person chose to be told. */
export const seed = (extra = {}, channels = ['telegram'], language = 'en', kinds = {}) => ({
  'settings.json': {
    language,
    kinds,
    channels: Object.fromEntries(channels.map((name) => [name, channelSettings[name]])),
  },
  'secrets.json': Object.fromEntries(channels.map((name) => [name, SEED_SECRETS[name]])),
  ...extra,
});

const running = [];

/** Stops every plugin the test started and removes its data. Register it with `afterEach`. */
export const cleanup = async () => {
  while (running.length > 0) {
    const {host, data} = running.pop();

    await host.stop();
    removeFolder(data);
  }
};

/** For a test that stopped the plugin itself: `cleanup` has nothing left to stop for it. */
export const forget = (current) => {
  const index = running.findIndex((entry) => entry.host === current.host);

  if (index >= 0) {
    removeFolder(running[index].data);
    running.splice(index, 1);
  }
};

const factsCount = () => logOf().split('facts: read').length - 1;

/**
 * Waits until the plugin has read the facts of the device (its name, its wget), more times than `before`. The plugin
 * gives the program ten seconds of the fake clock, so a test that moves the clock while it runs on a busy machine would
 * end it, and the first message would name the device "mndw".
 */
const factsRead = (before) => waitUntil('the facts are read', async () => factsCount(), (count) => count > before);

/** Starts the plugin on a seeded folder. */
export const start = async (documentsToSeed, {replies = {}} = {}) => {
  stub.reset();
  lateTimers.left = 1;
  stub.facts('hostname=test-device\nwget=wget-ssl\n');

  // The first send happens as the plugin starts, so how it goes is decided before.
  for (const [which, answer] of Object.entries(replies)) {
    stub.reply(which, answer);
  }

  const data = dataFolder(documentsToSeed);
  const host = await startHost(data);

  running.push({host, data});
  await factsRead(0);

  return {data, host};
};

/** Restarts the plugin on the folder it left. The fake clock starts at the epoch again. */
export const restart = async (current) => {
  await current.host.stop();
  running.pop();
  const before = factsCount();
  const host = await startHost(current.data);

  running.push({host, data: current.data});
  await factsRead(before);

  return {data: current.data, host};
};

/** Time for the plugin to do something that it should not do: a message that is not sent leaves nothing to wait for. */
export const quiet = () => sleep(300);

/** Waits until the counters on the device's storage show something: they are written after the queue and the state. */
export const counted = (data, check) => {
  return waitUntil(
    'the counters are written',
    async () => documents(data).includes('state.json') ? readDocument(data, 'state.json').counters : {},
    check,
  );
};

// The host's fake clock arms a timer at *the clock's time when it is armed* plus the delay, and the clock is moved over
// HTTP, so a step that lands between the plugin working out its wait and arming the timer makes that one timer a whole
// delay late. That is rare and is not the plugin's fault, so each test may have one late timer; a second one is a
// plugin that waits too long, and the test fails by its own assertion.
const lateTimers = {left: 1};
const ON_TIME_MS = 1500;

/** Waits for the n-th call after the clock moved to the time of a retry; a late timer is caught up with `catchUp` s. */
export const arrive = async (calls, catchUp = 600) => {
  for (;;) {
    const deadline = Date.now() + ON_TIME_MS;

    while (Date.now() < deadline) {
      if (stub.count() >= calls) {
        return stub.waitFor(calls);
      }

      await sleep(10);
    }

    if (lateTimers.left === 0) {
      throw new Error(`call ${calls} did not come at its planned time: ${JSON.stringify(await channelOf())}`);
    }

    lateTimers.left -= 1;
    await advanceClock(seconds(catchUp));
  }
};

/** Moves the clock to the planned time of the next try, and waits for that try. */
export const tryAgain = async (calls) => {
  const channel = await waitUntil('a next try is planned', () => channelOf(), (value) => value.nextTryAt !== undefined);
  const {now} = await readState();

  await advanceClock(seconds(channel.nextTryAt - now));

  return arrive(calls);
};

/** Waits until the plugin has planned its next try this many seconds ahead of the device's clock. */
export const plannedIn = (delay) =>
  waitUntil(
    `a try planned ${delay} s ahead`,
    async () => ({channel: await channelOf(), now: (await readState()).now}),
    ({channel, now}) => channel.nextTryAt !== undefined && Math.abs(channel.nextTryAt - now - delay) <= 1,
  );

export const channelOf = async (name = 'telegram') => (await readState()).channels[name];

export const textOf = (sent) => sent.body.text;

/** Waits for a line of the log: the plugin says what it decided. */
export const logged = (text) => waitUntil(`the log says: ${text}`, async () => logOf(), (log) => log.includes(text));
