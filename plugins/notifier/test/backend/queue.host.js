// What happens to waiting messages: when they are sent, how a failure is answered, and what survives a restart.
// Each test starts the plugin on a data folder it seeded, with the fake clock at the epoch. A seeded message has a
// time before the epoch (`at` below zero), as one that waited before the restart would.
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {afterEach, test} from 'node:test';

import {advanceClock, call, golden, logOf, readState, saveChannel, seconds, sleep, stub, waitUntil} from './lib.js';
import {dataFolder, documents, readDocument, removeFolder, startHost} from './host.js';

const TOKEN = '123456:SECRET_telegram_token';

const channelSettings = {
  telegram: {enabled: true, api: 'https://telegram.test', chat: '4242', proxy: ''},
  ntfy: {enabled: true, server: 'https://ntfy.test', priority: 3, proxy: ''},
};

const SEED_SECRETS = {telegram: {token: TOKEN}, ntfy: {topic: 'secret-topic-name'}};

const message = (text, at = -60) => ({text, at});

/** Documents for a device with Telegram on, and whatever else the test adds. */
const seed = (extra = {}, channels = ['telegram'], language = 'en') => ({
  'settings.json': {
    language,
    restartNotice: true,
    channels: Object.fromEntries(channels.map((name) => [name, channelSettings[name]])),
  },
  'secrets.json': Object.fromEntries(channels.map((name) => [name, SEED_SECRETS[name]])),
  ...extra,
});

const running = [];

afterEach(async () => {
  while (running.length > 0) {
    const {host, data} = running.pop();

    await host.stop();
    removeFolder(data);
  }
});

/** Starts the plugin on a seeded folder; `quiet` keeps the restart notice away (the device was up for a day). */
const start = async (documentsToSeed, {uptime = 86400, boot = 'boot-one', replies = {}} = {}) => {
  stub.reset();
  lateTimers.left = 1;
  stub.facts(`uptime=${uptime}\nboot=${boot}\nhostname=test-device\nwget=wget-ssl\n`);

  // The first send happens as the plugin starts, so how it goes is decided before.
  for (const [which, answer] of Object.entries(replies)) {
    stub.reply(which, answer);
  }

  const data = dataFolder(documentsToSeed);
  const host = await startHost(data);

  running.push({host, data});

  return {data, host};
};

/** Restarts the plugin on the folder it left. The fake clock starts at the epoch again. */
const restart = async (current) => {
  await current.host.stop();
  running.pop();

  const host = await startHost(current.data);

  running.push({host, data: current.data});

  return {data: current.data, host};
};

/** Time for the plugin to do something that it should not do: a message that is not sent leaves nothing to wait for. */
const quiet = () => sleep(300);

/** Waits until the counters on the device's storage show something: they are written after the queue and the state. */
const counted = (data, check) => {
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
const arrive = async (calls, catchUp = 600) => {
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
const tryAgain = async (calls) => {
  const channel = await waitUntil('a next try is planned', () => channelOf(), (value) => value.nextTryAt !== undefined);
  const {now} = await readState();

  await advanceClock(seconds(channel.nextTryAt - now));

  return arrive(calls);
};

/** Waits until the plugin has planned its next try this many seconds ahead of the device's clock. */
const plannedIn = (delay) =>
  waitUntil(
    `a try planned ${delay} s ahead`,
    async () => ({channel: await channelOf(), now: (await readState()).now}),
    ({channel, now}) => channel.nextTryAt !== undefined && Math.abs(channel.nextTryAt - now - delay) <= 1,
  );

const channelOf = async (name = 'telegram') => (await readState()).channels[name];

const textOf = (sent) => sent.body.text;

test('a message that waited before a restart is sent when the plugin starts, and the queue document goes', async () => {
  const {data} = await start(seed({'queue.json': {telegram: [message('first')]}}));
  const [sent] = await stub.waitFor(1);

  assert.equal(textOf(sent), 'first');
  assert.equal(sent.url, `https://telegram.test/bot${TOKEN}/sendMessage`);

  await waitUntil(
    'the queue is empty',
    () => channelOf(),
    (channel) => channel.waiting === 0 && channel.lastOk !== undefined,
  );

  assert.ok(!documents(data).includes('queue.json'));
  await counted(data, (counters) => counters.sent === 1);
});

test('without a network a message is tried again after 30 s, 1, 2, 5 and 10 minutes, then every 10', async () => {
  await start(seed({'queue.json': {telegram: [message('wait for me')]}}), {replies: {default: {exit: 4}}});
  await stub.waitFor(1);

  const delays = [30, 60, 120, 300, 600, 600, 600];
  let tries = 1;

  await plannedIn(delays[0]);
  assert.equal((await channelOf()).lastError.code, 'no-network');

  for (const [index, delay] of delays.slice(0, -1).entries()) {
    await advanceClock(seconds(delay) - 1000);
    await sleep(100);
    assert.equal(stub.count(), tries, `tried before ${delay} s were over`);

    await advanceClock(1000);
    tries += 1;
    await arrive(tries);
    await plannedIn(delays[index + 1]);
  }

  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await tryAgain(tries + 1);

  const channel = await waitUntil('the message is gone', () => channelOf(), (value) => value.waiting === 0);

  assert.ok(channel.lastOk > 0);
  assert.equal(new Set(stub.all().map(textOf)).size, 1, 'the same message each time');
});

test('a server that asks to wait is waited for as long as it says', async () => {
  await start(seed({'queue.json': {telegram: [message('slow down')]}}), {
    replies: {default: {exit: 8, http: '429', body: '{"ok":false,"parameters":{"retry_after":7}}'}},
  });
  await stub.waitFor(1);
  await plannedIn(7);

  assert.equal((await channelOf()).lastError.code, 'rate-limited');

  await advanceClock(6000);
  await sleep(100);
  assert.equal(stub.count(), 1);

  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await advanceClock(1000);
  await arrive(2);
});

test('a server that asks for less than five seconds is still given five', async () => {
  await start(seed({'queue.json': {telegram: [message('hurry')]}}), {
    replies: {default: {exit: 8, http: '429', body: '{"ok":false,"parameters":{"retry_after":1}}'}},
  });
  await stub.waitFor(1);
  await plannedIn(5);
});

test('a wrong token stops the channel until the person saves a new one, and the message is kept', async () => {
  const {data} = await start(seed({'queue.json': {telegram: [message('keep me')]}}), {
    replies: {default: {exit: 8, http: '401', body: '{"ok":false,"error_code":401,"description":"Unauthorized"}'}},
  });

  await stub.waitFor(1);

  const stopped = await waitUntil('the channel stops', () => channelOf(), (channel) => channel.stopped === 'bad-token');

  assert.equal(stopped.lastError.code, 'bad-token');
  assert.equal(stopped.waiting, 1);
  golden('state-stopped', await readState());

  await advanceClock(seconds(3 * 3600));
  await sleep(100);
  assert.equal(stub.count(), 1, 'it kept trying with a token that does not work');
  assert.ok(documents(data).includes('queue.json'));

  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await saveChannel('telegram', {secrets: {token: '123456:NEW_token'}});
  await stub.waitFor(2);

  assert.equal(stub.sent(2).url, 'https://telegram.test/bot123456:NEW_token/sendMessage');
  await waitUntil('sent', () => channelOf(), (channel) => channel.waiting === 0 && channel.stopped === undefined);
});

test('an address that sends the request on stops the channel, and the messages are kept, not dropped', async () => {
  const {data} = await start(seed({'queue.json': {telegram: [message('first'), message('second')]}}), {
    replies: {default: {exit: 8, http: '301', body: ''}},
  });

  await stub.waitFor(1);

  const stopped = await waitUntil(
    'the channel stops',
    () => channelOf(),
    (channel) => channel.stopped === 'redirected',
  );

  assert.deepEqual([stopped.lastError.code, stopped.lastError.http, stopped.waiting], ['redirected', 301, 2]);
  await advanceClock(1500);
  await sleep(100);
  assert.equal(stub.count(), 1, 'the next message went to an address that redirects');
  assert.equal(readDocument(data, 'state.json').counters.dropped, 0);
});

test('a chat the bot cannot find stops the channel with its own reason', async () => {
  await start(seed({'queue.json': {telegram: [message('nowhere')]}}), {
    replies: {default: {exit: 8, http: '400', body: '{"ok":false,"description":"Bad Request: chat not found"}'}},
  });
  await stub.waitFor(1);

  const channel = await waitUntil('the channel stops', () => channelOf(), (value) => value.stopped !== undefined);

  assert.equal(channel.stopped, 'chat-not-found');
});

test('a message the server refuses is dropped and the next one is sent', async () => {
  const {data} = await start(seed({'queue.json': {telegram: [message('too long', -90), message('fine', -80)]}}), {
    replies: {1: {exit: 8, http: '400', body: '{"ok":false,"description":"Bad Request: message is too long"}'}},
  });

  await stub.waitFor(1);
  await counted(data, (counters) => counters.dropped === 1);
  // A refused message still counts for the gap between two sends.
  await advanceClock(1000);
  await sleep(100);
  assert.equal(stub.count(), 1, 'the next message went within the gap');

  await advanceClock(200);
  await arrive(2);

  assert.deepEqual(stub.all().map(textOf), ['too long', 'fine']);

  const channel = await waitUntil('both gone', () => channelOf(), (value) => value.waiting === 0);

  assert.equal(channel.lastError.code, 'rejected');
});

test('a certificate refused three times in a row points at the clock of the device', async () => {
  await start(seed({'queue.json': {telegram: [message('secure')]}}), {replies: {default: {exit: 5}}});
  await stub.waitFor(1);
  await plannedIn(30);
  assert.equal((await channelOf()).lastError.code, 'certificate');

  await tryAgain(2);
  await plannedIn(60);
  await tryAgain(3);

  const channel = await waitUntil(
    'the hint',
    () => channelOf(),
    (value) => value.lastError.code === 'certificate-time',
  );

  assert.equal(channel.waiting, 1);
});

test('a server error is tried again; a call that hangs is stopped and tried again', async () => {
  await start(seed({'queue.json': {telegram: [message('flaky')]}}), {
    replies: {1: {exit: 8, http: '502'}, 2: {exit: 'hang'}},
  });
  await stub.waitFor(1);
  await plannedIn(30);
  assert.equal((await channelOf()).lastError.code, 'server-error');
  assert.equal((await channelOf()).lastError.http, 502);

  await tryAgain(2);
  // The call is stopped when its 25 s are over on the host's clock.
  await advanceClock(seconds(25));
  await waitUntil('the stopped call', () => channelOf(), (value) => value.lastError.code === 'timeout');
  await plannedIn(60);

  await tryAgain(3);
  await waitUntil('sent', () => channelOf(), (value) => value.waiting === 0);
});

test('more than five waiting messages go as one summary, and the queue is kept whole while it fails', async () => {
  const queued = Array.from({length: 50}, (_, index) => message(`message ${index + 1}`, -7200 + index));
  const {data} = await start(seed({'queue.json': {telegram: queued}}), {replies: {default: {exit: 4}}});
  const [summary] = await stub.waitFor(1);

  assert.deepEqual(textOf(summary).split('\n'), [
    '50 messages were waiting. The oldest waited 2 h.',
    ...queued.map((item) => item.text),
  ]);
  assert.equal((await channelOf()).waiting, 50, 'a failed summary must not lose a message');
  assert.equal(readDocument(data, 'queue.json').telegram.length, 50);

  await plannedIn(30);
  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await tryAgain(2);

  await waitUntil('all gone', () => channelOf(), (channel) => channel.waiting === 0);
  assert.ok(!documents(data).includes('queue.json'));
  await counted(data, (counters) => counters.summaries === 1);
});

test('a full queue survives a restart and is sent as one summary after it', async () => {
  const queued = Array.from({length: 50}, (_, index) => message(`message ${index + 1}`, -300 + index));
  const first = await start(seed({'queue.json': {telegram: queued}}), {replies: {default: {exit: 4}}});

  await stub.waitFor(1);
  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});

  const second = await restart(first);

  await waitUntil('the second send', async () => stub.count(), (count) => count >= 2);

  assert.match(textOf(stub.sent(2)), /^50 messages were waiting\. The oldest waited 5 min\./);
  await waitUntil('all gone', () => channelOf(), (channel) => channel.waiting === 0);
  assert.ok(!documents(second.data).includes('queue.json'));
});

test('a message waits at most a day, and a queue holds at most fifty messages', async () => {
  const old = message('a day and an hour old', -(25 * 3600));
  const fresh = message('fresh', -100);
  const {data} = await start(seed({'queue.json': {telegram: [old, fresh]}}));

  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['fresh']);
  await counted(data, (counters) => counters.expired === 1);
  assert.match(logOf(), /telegram: dropped 1 messages older than a day/);
  assert.ok(!logOf().includes('a day and an hour old'));
});

test('a queue that is full loses its oldest message to a new one', async () => {
  const queued = Array.from({length: 50}, (_, index) => message(`message ${index + 1}`, -3000 + index));
  const {data} = await start(seed({'queue.json': {telegram: queued}}), {uptime: 90, replies: {default: {exit: 4}}});

  await stub.waitFor(1);

  assert.equal(readDocument(data, 'queue.json').telegram.length, 50);
  await counted(data, (counters) => counters.lost === 1);
  assert.equal(readDocument(data, 'queue.json').telegram.at(-1).kind, 'restarted');
});

test('up to five messages go one by one, a second or more apart', async () => {
  await start(seed({'queue.json': {telegram: [message('one', -30), message('two', -20), message('three', -10)]}}));
  await stub.waitFor(1);
  await waitUntil('the first is recorded as sent', () => channelOf(), (channel) => channel.lastOk !== undefined);
  await advanceClock(1000);
  await sleep(100);
  assert.equal(stub.count(), 1, 'the next message went within a second');

  await advanceClock(200);
  await stub.waitFor(2);
  await waitUntil('the second is recorded as sent', () => channelOf(), (channel) => channel.waiting === 1);
  await advanceClock(1200);
  await stub.waitFor(3);

  assert.deepEqual(stub.all().map(textOf), ['one', 'two', 'three']);
});

test('a channel that is off keeps its messages, and sends them when it is turned on', async () => {
  await start({
    ...seed({'queue.json': {telegram: [message('held')]}}),
    'settings.json': {language: 'en', channels: {telegram: {...channelSettings.telegram, enabled: false}}},
  });
  await quiet();
  assert.equal(stub.count(), 0);
  assert.equal((await channelOf()).waiting, 1);

  await saveChannel('telegram', {enabled: true});
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['held']);
});

test('turning a stopped channel off and on again tries again at once, and keeps the messages', async () => {
  await start(seed({'queue.json': {telegram: [message('keep me')]}}), {
    replies: {default: {exit: 8, http: '401', body: '{"ok":false,"error_code":401,"description":"Unauthorized"}'}},
  });
  await stub.waitFor(1);
  await waitUntil('the channel stops', () => channelOf(), (channel) => channel.stopped === 'bad-token');

  await saveChannel('telegram', {enabled: false});
  assert.equal((await channelOf()).stopped, undefined);
  assert.equal((await channelOf()).waiting, 1);
  await quiet();
  assert.equal(stub.count(), 1, 'a channel that is off sent');

  await saveChannel('telegram', {enabled: true});
  await stub.waitFor(2);
  await waitUntil('the channel stops again', () => channelOf(), (channel) => channel.stopped === 'bad-token');
  assert.equal((await channelOf()).waiting, 1);
});

test('turning a channel off and on does not give it the pause between two messages back', async () => {
  await start(seed({'queue.json': {telegram: [message('one', -30), message('two', -20)]}}));
  await stub.waitFor(1);
  await waitUntil('the first is recorded as sent', () => channelOf(), (channel) => channel.lastOk !== undefined);

  await saveChannel('telegram', {enabled: false});
  await saveChannel('telegram', {enabled: true});
  await advanceClock(500);
  await sleep(100);
  assert.equal(stub.count(), 1, 'the second message went within a second of the first');

  await advanceClock(700);
  await stub.waitFor(2);
});

test('the page can discard what waits', async () => {
  const {data} = await start(seed({'queue.json': {telegram: [message('never mind')]}}), {
    replies: {default: {exit: 4}},
  });

  await stub.waitFor(1);

  const answer = await call('POST', '/channel/clear', {id: 'telegram'});

  assert.equal(answer.body.waiting, 0);
  assert.ok(!documents(data).includes('queue.json'));
});

/** Waits for a line of the log: the plugin says what it decided about the restart notice. */
const logged = (text) => waitUntil(`the log says: ${text}`, async () => logOf(), (log) => log.includes(text));

test('the device restarting is announced once, in the chosen language, to every channel that is on', async () => {
  const first = await start(seed({}, ['telegram', 'ntfy'], 'ru'), {uptime: 125});
  const sent = await stub.waitFor(2);

  assert.deepEqual(sent.map((item) => item.url), [
    `https://telegram.test/bot${TOKEN}/sendMessage`,
    'https://ntfy.test/',
  ]);
  assert.equal(sent[0].body.text, 'Устройство test-device перезагрузилось 2 мин назад.');
  assert.equal(sent[1].body.message, 'Устройство test-device перезагрузилось 2 мин назад.');
  await logged('restart: announced to 2 channels');
  await counted(first.data, (counters) => counters.sent === 2);
  await restart(first);
  await logged('restart: this boot was announced already');

  assert.equal(stub.count(), 2, 'the same boot was announced twice');
});

test('a new boot of the device is announced, and the same boot is not, whatever the clock says', async () => {
  const documentsToSeed = seed({'state.json': {bootId: 'boot-one', counters: {}}});

  await start(documentsToSeed, {uptime: 125, boot: 'boot-one'});
  await logged('restart: this boot was announced already');
  assert.equal(stub.count(), 0);

  await start(documentsToSeed, {uptime: 125, boot: 'boot-two'});
  assert.equal((await stub.waitFor(1))[0].body.text, 'The device test-device restarted 2 min ago.');
});

test('a restart notice is worded when it is sent, so a late one tells how long ago it was', async () => {
  const queued = {kind: 'restarted', at: -60, up: 0};

  await start(seed({'queue.json': {telegram: [queued]}}), {replies: {default: {exit: 4}}});
  assert.equal((await stub.waitFor(1))[0].body.text, 'The device test-device restarted 1 min ago.');

  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await plannedIn(30);
  await advanceClock(seconds(600));
  assert.match((await arrive(2))[1].body.text, /^The device test-device restarted 1\d min ago\.$/);
});

// The device's clock was wrong when these were queued and was set since: the fake clock cannot jump, so a message of
// this boot is stamped far behind it, as one written in 1970 would be.
const BOOT_ONE = {boot: 'boot-one', up: 60};

test('a message of this boot is read by the uptime, so a clock that was set does not make it a day old', async () => {
  const written = {kind: 'restarted', at: -400000, ...BOOT_ONE};
  const {data} = await start(seed({'queue.json': {telegram: [written]}, 'state.json': {bootId: 'boot-one'}}), {
    uptime: 200,
  });

  assert.equal((await stub.waitFor(1))[0].body.text, 'The device test-device restarted 3 min ago.');
  await counted(data, (counters) => counters.sent === 1);
  assert.equal(readDocument(data, 'state.json').counters.expired, 0);
});

test('a message of an earlier boot keeps the time it was written with', async () => {
  const written = {kind: 'restarted', at: -7200, boot: 'boot-zero', up: 60};

  await start(seed({'queue.json': {telegram: [written]}, 'state.json': {bootId: 'boot-one'}}), {uptime: 200});
  assert.equal((await stub.waitFor(1))[0].body.text, 'The device test-device restarted 2 h ago.');
});

test('an earlier boot and this one wait side by side, each by its own clock', async () => {
  const earlier = {kind: 'restarted', at: -7200, boot: 'boot-zero', up: 60};
  const current = {kind: 'restarted', at: -400000, ...BOOT_ONE};
  const {data} = await start(
    seed({'queue.json': {telegram: [earlier, current]}, 'state.json': {bootId: 'boot-one'}}),
    {uptime: 200},
  );

  await stub.waitFor(1);
  await advanceClock(1200);
  await arrive(2, 2);

  assert.deepEqual(stub.all().map((item) => item.body.text), [
    'The device test-device restarted 2 h ago.',
    'The device test-device restarted 3 min ago.',
  ]);
  await counted(data, (counters) => counters.sent === 2);
});

test('the page is told how long a message of this boot has waited by the uptime', async () => {
  const written = {text: 'waiting', at: -400000, ...BOOT_ONE};

  await start(seed({'queue.json': {telegram: [written]}, 'state.json': {bootId: 'boot-one'}}), {
    uptime: 200,
    replies: {default: {exit: 4}},
  });
  await stub.waitFor(1);

  const {now} = await readState();
  const channel = await channelOf();

  assert.ok(now - channel.oldest >= 140 && now - channel.oldest <= 145, `the oldest waited ${now - channel.oldest} s`);
  assert.ok(now - channel.lastError.at <= 5, 'the last problem is of this moment');
});

test('the restart is not announced when the device has been up a while', async () => {
  await start(seed({}), {uptime: 601});
  await logged('restart: not announced, the device has been up a while');

  assert.equal(stub.count(), 0);
});

test('the restart is not announced when its switch is off', async () => {
  await start({...seed({}), 'settings.json': {...seed({})['settings.json'], restartNotice: false}}, {uptime: 30});
  await logged('restart: not announced, the switch is off');

  assert.equal(stub.count(), 0);
});

test('after a success the retry ladder starts again at 30 s', async () => {
  await start(seed({'queue.json': {telegram: [message('one'), message('two')]}}), {
    replies: {1: {exit: 4}, 2: {exit: 4}, 3: {exit: 0, http: '200', body: '{"ok":true}'}, 4: {exit: 4}},
  });
  await stub.waitFor(1);
  await plannedIn(30);
  await tryAgain(2);
  await plannedIn(60);
  await tryAgain(3);

  // The second message is tried after the gap, fails, and waits as if nothing had failed before.
  await arrive(4);
  await plannedIn(30);
});

test('a certificate refusal counts only when it comes again and again, not with another failure in between', async () => {
  await start(seed({'queue.json': {telegram: [message('secure')]}}), {
    replies: {1: {exit: 5}, 2: {exit: 5}, 3: {exit: 4}, 4: {exit: 5}},
  });
  await stub.waitFor(1);
  await plannedIn(30);
  await tryAgain(2);
  await plannedIn(60);
  await tryAgain(3);
  await plannedIn(120);
  await tryAgain(4);

  const channel = await waitUntil(
    'the fourth failure',
    () => channelOf(),
    (value) => value.lastError.code === 'certificate',
  );

  assert.equal(channel.stopped, undefined);
});

test('a step that goes wrong in the plugin does not end the sending', async () => {
  // The first send hangs, and meanwhile the person asks for a test and then turns the channel off with no token.
  const {data} = await start(seed({'queue.json': {telegram: [message('wait for me')]}}), {
    replies: {1: {exit: 'hang'}},
  });

  await stub.waitFor(1);

  const test = call('POST', '/channel/test', {id: 'telegram'});

  await sleep(100);
  await saveChannel('telegram', {enabled: false, removeSecrets: ['token']});
  await advanceClock(seconds(25));
  assert.deepEqual((await test).body, {ok: false, code: 'not-configured'});

  // The channel is set up again and the waiting message goes.
  await saveChannel('telegram', {enabled: true, secrets: {token: TOKEN}});
  await arrive(2);
  await waitUntil('the message is gone', () => channelOf(), (channel) => channel.waiting === 0);
  assert.ok(!documents(data).includes('queue.json'));
});

test('saving the settings of a channel that keeps failing tries at once and starts the ladder again', async () => {
  await start(seed({'queue.json': {telegram: [message('wait for me')]}}), {replies: {default: {exit: 4}}});
  await stub.waitFor(1);
  await plannedIn(30);
  await tryAgain(2);
  await plannedIn(60);

  await saveChannel('telegram', {enabled: true, chat: '4242', secrets: {token: TOKEN}});
  await arrive(3);
  await plannedIn(30);
});

/** A send that waits for its answer while the person saves the channel again, then gets that answer. */
const answeredAfterASave = async (heldAnswer) => {
  const {data} = await start(seed({'queue.json': {telegram: [message('wait for me')]}}), {
    replies: {1: {...heldAnswer, held: true}},
  });

  await stub.waitFor(1);
  await saveChannel('telegram', {enabled: true, chat: '4242', secrets: {token: '654321:NEW_token'}});
  stub.release();

  return data;
};

test('an answer to the old settings does not stop the channel that the person just corrected', async () => {
  await answeredAfterASave({exit: 8, http: '401', body: '{"ok":false}'});

  // The channel tries again at once with the new settings, and the message goes.
  await arrive(2);
  await waitUntil('the message is gone', () => channelOf(), (channel) => channel.waiting === 0);

  assert.equal((await channelOf()).stopped, undefined);
});

test('an answer to the old settings does not drop a message that the new settings would deliver', async () => {
  const data = await answeredAfterASave({exit: 8, http: '400',
    body: '{"ok":false,"description":"Bad Request: chat not found"}'});

  await arrive(2);
  await waitUntil('the message is gone', () => channelOf(), (channel) => channel.waiting === 0);
  await counted(data, (counters) => counters.sent === 1);
  assert.equal(readDocument(data, 'state.json').counters.dropped, 0);
});

test('a removed token is in no file of the plugin, not in the log, and not used by the next send', async () => {
  const {data} = await start(seed({'queue.json': {telegram: [message('wait for me')]}}), {
    replies: {default: {exit: 4}},
  });

  await stub.waitFor(1);
  await saveChannel('telegram', {enabled: false, removeSecrets: ['token']});

  const everything = readdirSync(data, {recursive: true, withFileTypes: true})
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');

  assert.ok(!everything.includes(TOKEN), 'the token is still in a file');
  assert.ok(!logOf().includes(TOKEN), 'the token is in the log');

  // The message waits, and a send after a new token goes with that token alone.
  await advanceClock(seconds(3600));
  await sleep(100);
  assert.equal(stub.count(), 1, 'a send went out with no token');

  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await saveChannel('telegram', {enabled: true, secrets: {token: '654321:NEW_token'}});
  await arrive(2);
  assert.equal(stub.sent(2).url, 'https://telegram.test/bot654321:NEW_token/sendMessage');
});

test('the answer to a test that was pressed before the settings were saved reaches the page and does nothing else', async () => {
  await start(seed({}), {replies: {1: {exit: 8, http: '401', body: '{"ok":false}', held: true}}});

  const pressed = call('POST', '/channel/test', {id: 'telegram'});

  await stub.waitFor(1);
  await saveChannel('telegram', {enabled: true, chat: '4242', secrets: {token: '654321:NEW_token'}});
  stub.release();

  assert.deepEqual((await pressed).body, {ok: false, code: 'bad-token', http: 401});

  const channel = await channelOf();

  assert.equal(channel.stopped, undefined);
  assert.equal(channel.lastError, undefined);
});
