// What happens to waiting messages: when they are sent, how a failure is answered, and what survives a restart.
import assert from 'node:assert/strict';
import {chmodSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {afterEach, test} from 'node:test';

import {
  advanceClock,
  advanceUntil,
  bus,
  call,
  golden,
  logOf,
  readState,
  saveChannel,
  seconds,
  sleep,
  stub,
  waitUntil,
} from './lib.js';
import {documents, readDocument} from './host.js';
import {
  TOKEN,
  arrive,
  channelOf,
  channelSettings,
  cleanup,
  counted,
  message,
  plannedIn,
  quiet,
  restart,
  seed,
  start,
  textOf,
  tryAgain,
} from './support.js';

afterEach(cleanup);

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
  golden('state-waiting', await readState());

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
  // The plugin may have armed its wait after the first step; a small step looks again, and a late timer is caught up.
  await advanceUntil('the second try', () => stub.count() >= 2, {upToMs: seconds(20), stepMs: 1000});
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

  await advanceUntil('the second message', () => stub.count() >= 2, {upToMs: 1000, stepMs: 200});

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
  await advanceUntil(
    'the stopped call',
    async () => (await channelOf()).lastError.code === 'timeout',
    {upToMs: seconds(30), stepMs: seconds(5)},
  );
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

test('a slow write of the queue does not land after a newer one', async () => {
  const {data} = await start(seed());

  await call('POST', '/test/store/stale', {step: 'start'});
  await waitUntil(
    'a write is held',
    async () => (await call('GET', '/test/store/stale')).body.holding,
    Boolean,
  );
  // The queue is empty now, and written again while the first write is not done.
  await call('POST', '/test/store/stale', {step: 'second'});
  await sleep(300);
  await call('POST', '/test/store/stale', {step: 'release'});
  await sleep(500);

  assert.ok(!documents(data).includes('queue.json'), 'the old copy of the queue came after the new one');
});

test('several tasks that write the queue at once leave on the disk what is in memory', async () => {
  const {data} = await start(seed());

  await call('POST', '/test/store/race', {tasks: 6, rounds: 40});
  await waitUntil(
    'the tasks are done',
    async () => (await call('GET', '/test/store/race')).body.pending,
    (pending) => pending === 0,
  );
  // A write that is still on its way when the last task ends would land after what is read here.
  await sleep(500);

  const memory = (await call('GET', '/test/store/race')).body.waiting;
  const disk = readDocument(data, 'queue.json').ntfy.map((item) => item.text).sort();

  assert.equal(memory.length, 6);
  assert.deepEqual(disk, memory);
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
  const {data} = await start(seed({'queue.json': {telegram: queued}}, ['telegram'], 'en', {restart: {on: true}}), {
    replies: {default: {exit: 4}},
  });

  await stub.waitFor(1);
  await bus.send('daemon.started', {version: '0.9.0', device_rebooted: true, device_uptime_ms: 60_000});
  await advanceUntil(
    'a message was lost',
    () => documents(data).includes('state.json') && readDocument(data, 'state.json').counters.lost === 1,
    {upToMs: seconds(31), stepMs: seconds(5)},
  );

  const waiting = readDocument(data, 'queue.json').telegram;

  assert.equal(waiting.length, 50);
  assert.equal(waiting.at(-1).kind, 'events');
});

test('up to five messages go one by one, a second or more apart', async () => {
  await start(seed({'queue.json': {telegram: [message('one', -30), message('two', -20), message('three', -10)]}}));
  await stub.waitFor(1);
  await waitUntil('the first is recorded as sent', () => channelOf(), (channel) => channel.lastOk !== undefined);
  await advanceClock(1000);
  await sleep(100);
  assert.equal(stub.count(), 1, 'the next message went within a second');

  await advanceUntil('the second message', () => stub.count() >= 2, {upToMs: 1000, stepMs: 200});
  await waitUntil('the second is recorded as sent', () => channelOf(), (channel) => channel.waiting === 1);
  await advanceUntil('the third message', () => stub.count() >= 3, {upToMs: 2000, stepMs: 300});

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
  await quiet();
  await advanceClock(500);
  await sleep(100);
  assert.equal(stub.count(), 1, 'the second message went within a second of the first');

  await advanceUntil('the second message', () => stub.count() >= 2, {upToMs: 1000, stepMs: 200});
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

test('a restart notice is worded when it is sent, so a late one tells how long ago it was', async () => {
  const queued = {kind: 'restarted', at: -60, up: 0};

  await start(seed({'queue.json': {telegram: [queued]}}), {replies: {default: {exit: 4}}});
  assert.equal((await stub.waitFor(1))[0].body.text, 'The device test-device restarted 1 min ago.');

  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await plannedIn(30);
  await advanceClock(seconds(600));
  assert.match((await arrive(2))[1].body.text, /^The device test-device restarted 1\d min ago\.$/);
});

test('a message of an earlier start of the plugin keeps the time it was written with', async () => {
  const written = {kind: 'restarted', at: -7200, boot: 'run-earlier', up: 60};

  await start(seed({'queue.json': {telegram: [written]}}));
  assert.equal((await stub.waitFor(1))[0].body.text, 'The device test-device restarted 2 h ago.');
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

  let answered = false;

  test.then(() => {
    answered = true;
  }, () => {
    answered = true;
  });
  await advanceUntil('the test is answered', () => answered, {upToMs: seconds(30), stepMs: seconds(5)});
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

const NTFY_SECRETS = {topic: 'secret-topic-name'};

test('removing the settings of a channel takes all of it away, and leaves the other channel as it was', async () => {
  const {data, host} = await start(
    seed({'queue.json': {telegram: [message('one'), message('two')], ntfy: [message('other')]}}, ['telegram', 'ntfy']),
    {replies: {default: {exit: 4}}},
  );

  await stub.waitFor(2);
  await waitUntil(
    'both channels have failed and wait',
    async () => [await channelOf('telegram'), await channelOf('ntfy')],
    ([telegram, ntfy]) => telegram.lastError !== undefined && ntfy.lastError !== undefined,
  );

  const ntfyBefore = await channelOf('ntfy');
  const answer = await call('POST', '/channel/reset', {id: 'telegram'});

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, {
    enabled: false,
    configured: false,
    secrets: {token: false},
    waiting: 0,
    api: 'https://api.telegram.org',
    chat: '',
    proxy: '',
  });
  assert.deepEqual(await channelOf('ntfy'), ntfyBefore);

  // The documents on the device: nothing of the channel is left, and the other channel is as it was.
  const settings = readDocument(data, 'settings.json').channels;

  assert.deepEqual(settings.telegram, {enabled: false, api: 'https://api.telegram.org', chat: '', proxy: ''});
  assert.deepEqual(settings.ntfy, channelSettings.ntfy);
  assert.deepEqual(readDocument(data, 'secrets.json'), {ntfy: NTFY_SECRETS});
  assert.deepEqual(Object.keys(readDocument(data, 'queue.json')), ['ntfy']);
  assert.equal(readDocument(data, 'queue.json').ntfy.length, 1);

  const written = readDocument(data, 'state.json').channels;

  assert.deepEqual(written.telegram, {});
  assert.equal(written.ntfy.lastError.code, 'no-network');
  assert.ok(!(await readState()).channels.telegram.nextTryAt);

  // It is the same after a restart.
  await restart({data, host});
  assert.equal((await channelOf('telegram')).configured, false);
  assert.equal((await channelOf('telegram')).waiting, 0);
  assert.equal((await channelOf('ntfy')).waiting, 1);
});

test('removing the settings of a stopped channel lifts its stop and its pause', async () => {
  await start(seed({'queue.json': {telegram: [message('one')]}}), {
    replies: {default: {exit: 8, http: '401', body: '{"ok":false}'}},
  });
  await waitUntil('the channel stopped', () => channelOf(), (channel) => channel.stopped === 'bad-token');

  const answer = await call('POST', '/channel/reset', {id: 'telegram'});

  assert.equal(answer.body.stopped, undefined);
  assert.equal(answer.body.lastError, undefined);

  // A channel that is set up again and has a message waits for nothing from the old life.
  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await saveChannel('telegram', {enabled: true, chat: '4242', secrets: {token: TOKEN}});
  assert.equal((await channelOf()).stopped, undefined);
});

for (
  const [name, held] of [
    ['arrives', {exit: 0, http: '200', body: '{"ok":true}'}],
    ['fails', {exit: 4}],
  ]
) {
  test(`a message that is on its way when the settings are removed ${name} without a trace`, async () => {
    const {data} = await start(seed({'queue.json': {telegram: [message('on its way'), message('second')]}}), {
      replies: {1: {...held, held: true}},
    });

    await stub.waitFor(1);

    const answer = await call('POST', '/channel/reset', {id: 'telegram'});

    assert.equal(answer.body.waiting, 0);
    stub.release();

    // The answer is given time to arrive before the clock moves, or the fake clock ends the call as a timeout.
    await quiet();
    await advanceClock(seconds(3600));
    await quiet();

    // It did not come back into the queue, it wrote no success or problem, and nothing else was sent.
    const channel = await channelOf();

    assert.equal(channel.waiting, 0);
    assert.equal(channel.lastOk, undefined);
    assert.equal(channel.lastError, undefined);
    assert.equal(channel.stopped, undefined);
    assert.equal(stub.count(), 1);
    assert.ok(!documents(data).includes('queue.json'));
    assert.deepEqual(readDocument(data, 'state.json').channels.telegram, {});
    assert.equal(readDocument(data, 'state.json').counters.sent, 0);
    assert.equal(readDocument(data, 'state.json').counters.failed, 0);
  });
}

test('a removal that cannot be written changes nothing, and says so', async () => {
  const {data} = await start(seed({'queue.json': {telegram: [message('wait for me')]}}), {
    replies: {default: {exit: 4}},
  });

  await stub.waitFor(1);

  const before = await channelOf();
  const settings = readDocument(data, 'settings.json');

  // The folder takes no new file: the documents are written by replacing them.
  chmodSync(data, 0o555);

  const answer = await call('POST', '/channel/reset', {id: 'telegram'});

  chmodSync(data, 0o755);

  assert.equal(answer.status, 500);
  assert.deepEqual(await channelOf(), before);
  assert.deepEqual(readDocument(data, 'settings.json'), settings);
  assert.deepEqual(readDocument(data, 'secrets.json'), {telegram: {token: TOKEN}});
  assert.equal(readDocument(data, 'queue.json').telegram.length, 1);
});

test('removing the settings of a channel that does not exist is refused', async () => {
  await start(seed({}));
  assert.equal((await call('POST', '/channel/reset', {id: 'sms'})).status, 404);
});

test('the answer to a test that was pressed before the settings were removed reaches the page and writes nothing', async () => {
  const {data} = await start(seed({}), {replies: {1: {exit: 8, http: '401', body: '{"ok":false}', held: true}}});

  const pressed = call('POST', '/channel/test', {id: 'telegram'});

  await stub.waitFor(1);
  await call('POST', '/channel/reset', {id: 'telegram'});
  stub.release();

  assert.deepEqual((await pressed).body, {ok: false, code: 'bad-token', http: 401});

  const channel = await channelOf();

  assert.equal(channel.stopped, undefined);
  assert.equal(channel.lastError, undefined);
  assert.deepEqual(readDocument(data, 'state.json').channels.telegram, {});
});
