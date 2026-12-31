// Removing the settings of a channel when the storage fails or other requests come meanwhile: all of it or none, and the
// routes that write settings take turns. The test host's storage can be told to refuse, hold or throw at a write of a
// document (stub-events.lua, `/test/fault`).
import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';

import {advanceClock, call, seconds, sleep, stub, waitUntil} from './lib.js';
import {documents, readDocument} from './host.js';
import {TOKEN, channelOf, cleanup, message, quiet, restart, seed, start} from './support.js';

afterEach(cleanup);

const OK = {exit: 0, http: '200', body: '{"ok":true}'};
const fault = (body) => call('POST', '/test/fault', body);
const reset = (id = 'telegram') => call('POST', '/channel/reset', {id});
const settledIn = (pending, ms) => Promise.race([pending, sleep(ms).then(() => null)]);

/** Waits until a write of a document has reached the hold: `name#n`, the n-th write from the last `fault` call. */
const held = (name) =>
  waitUntil(
    `${name} is held`,
    async () => (await call('GET', '/test/fault')).body.holding,
    (holding) => holding[name] === true,
  );

/** The documents that hold a channel, as the device keeps them. */
const onDisk = (data, kind = 'telegram') => {
  const has = (name) => documents(data).includes(name);

  return {
    settings: readDocument(data, 'settings.json').channels[kind],
    secrets: readDocument(data, 'secrets.json')[kind] ?? null,
    queue: has('queue.json') ? readDocument(data, 'queue.json')[kind] ?? null : null,
    state: has('state.json') ? readDocument(data, 'state.json').channels[kind] ?? null : null,
  };
};

/** A channel that is on, has a token and one message that cannot go, with what the sender knows of it on the disk. */
const waiting = async () => {
  const started = await start(seed({'queue.json': {telegram: [message('one')]}}), {replies: {default: {exit: 4}}});

  await stub.waitFor(1);
  await waitUntil(
    'the problem is on the disk',
    async () => onDisk(started.data).state ?? {},
    (state) => state.lastError !== undefined,
  );
  await quiet();

  return started;
};

// The queue and the state are also written by the sender, which the removal wakes: it may take the first refusal, and
// the removal's own write is the second. Two refusals fail the removal either way.
const REFUSALS = {'settings.json': [true], 'secrets.json': [true], 'queue.json': [true, true],
  'state.json': [true, true]};

for (const [name, refusals] of Object.entries(REFUSALS)) {
  test(`a removal that cannot write ${name} changes nothing in memory or on the disk, and the next one goes through`, async () => {
    const {data} = await waiting();
    const memory = await channelOf();
    const disk = onDisk(data);

    await fault({fail: {[name]: refusals}});

    assert.equal((await reset()).status, 500);
    await quiet();

    assert.deepEqual(await channelOf(), memory);
    assert.deepEqual(onDisk(data), disk);
    assert.equal(stub.count(), 1, 'a send went out while the removal was undone');

    // Nothing is left in the way of the next one.
    assert.equal((await reset()).status, 200);
    assert.equal((await channelOf()).configured, false);
    assert.equal(onDisk(data).secrets, null);
    assert.equal(onDisk(data).queue, null);
    assert.equal(onDisk(data).settings.enabled, false);
  });
}

test('when the undo cannot write the secrets either, the disk holds a channel that is off, not one that is on without its token', async () => {
  const current = await start(seed({}));

  await quiet();
  await fault({fail: {'state.json': [true, true, true, true], 'secrets.json': [false, true]}});
  assert.equal((await reset()).status, 500);

  assert.equal(readDocument(current.data, 'settings.json').channels.telegram.enabled, false);
  await restart(current);
  assert.equal((await channelOf()).enabled, false);
});

test('a stopped channel stays stopped while a failed removal is undone', async () => {
  await start(seed({'queue.json': {telegram: [message('one')]}}), {
    replies: {1: {exit: 8, http: '401', body: '{}'}, default: OK},
  });
  await waitUntil('stopped', () => channelOf(), (channel) => channel.stopped === 'bad-token');
  await quiet();

  // The secrets cannot be written the first time, and the undo is held at the settings, so that a send could go.
  await fault({fail: {'secrets.json': [true]}, hold: {'settings.json': [2]}});

  const pending = reset();

  await held('settings.json#2');
  await quiet();
  assert.equal(stub.count(), 1, 'a stopped channel sent while the undo wrote');
  await fault({release: 'settings.json#2'});
  assert.equal((await pending).status, 500);
  await quiet();

  const channel = await channelOf();

  assert.equal(channel.stopped, 'bad-token');
  assert.equal(channel.waiting, 1);
  assert.equal(channel.lastOk, undefined);
});

test('a message that is queued while a removal writes is kept when the removal fails', async () => {
  const {data} = await waiting();

  await fault({fail: {'settings.json': [true]}, hold: {'settings.json': [1]}});

  const pending = reset();

  await held('settings.json#1');
  await call('POST', '/test/enqueue', {channel: 'telegram', text: 'late'});
  await fault({release: 'settings.json#1'});
  assert.equal((await pending).status, 500);

  assert.equal((await channelOf()).waiting, 2);
  await waitUntil('both are on the disk', async () => onDisk(data).queue?.length ?? 0, (count) => count === 2);
});

test('a message that arrives while a failing removal writes goes once, not twice', async () => {
  await start(seed({'queue.json': {telegram: [message('once')]}}), {replies: {1: {...OK, held: true}, default: OK}});
  await stub.waitFor(1);
  await fault({fail: {'settings.json': [true]}, hold: {'settings.json': [1]}});

  const pending = reset();

  await held('settings.json#1');
  stub.release();
  await quiet();
  await fault({release: 'settings.json#1'});
  assert.equal((await pending).status, 500);
  await quiet();
  await advanceClock(seconds(700));
  await quiet();

  assert.equal(stub.count(), 1, 'the one message was sent more than once');
  assert.equal((await channelOf()).waiting, 0);
});

test('a test message on its way that is answered with success when the settings are removed leaves no success behind', async () => {
  const {data} = await start(seed({}), {replies: {1: {...OK, held: true}}});
  const pressed = call('POST', '/channel/test', {id: 'telegram'});

  await stub.waitFor(1);
  assert.equal((await reset()).status, 200);
  stub.release();

  assert.deepEqual((await pressed).body, {ok: true});
  await quiet();
  assert.equal((await channelOf()).lastOk, undefined);
  assert.deepEqual(readDocument(data, 'state.json').channels.telegram, {});
});

test('a save that comes while the removal writes waits for it, and is the last word', async () => {
  const {data} = await start(seed({}));

  await quiet();
  await fault({hold: {'settings.json': [1]}});

  const removal = reset();

  await held('settings.json#1');

  const save = call('POST', '/channel/save', {id: 'telegram', chat: '777',
    secrets: {token: '999999:NEW_secret_token'}});

  assert.equal(await settledIn(save, 600), null, 'the save was answered while the removal was still writing');
  await fault({release: 'settings.json#1'});
  assert.equal((await removal).status, 200);
  assert.equal((await save).status, 200);

  // The save came after the removal, so the channel has what the save said, in memory and on the disk.
  const channel = await channelOf();

  assert.equal(channel.chat, '777');
  assert.equal(channel.secrets.token, true);
  assert.equal(onDisk(data).settings.chat, '777');
  assert.equal(onDisk(data).secrets.token, '999999:NEW_secret_token');
});

test('a save that waits for a removal that fails is made on what the failure gave back', async () => {
  const {data} = await start(seed({}));

  await quiet();
  await fault({fail: {'secrets.json': [true]}, hold: {'secrets.json': [1]}});

  const removal = reset();

  await held('secrets.json#1');

  const save = call('POST', '/channel/save', {id: 'telegram', chat: '777'});

  await settledIn(save, 300);
  await fault({release: 'secrets.json#1'});
  assert.equal((await removal).status, 500);
  assert.equal((await save).status, 200);

  assert.equal((await channelOf()).chat, '777');
  assert.equal(onDisk(data).settings.chat, '777');
  assert.equal(onDisk(data).secrets.token, TOKEN);
});

test('two removals at once: the second sees what the first left, and a failure of the first is undone for both', async () => {
  const {data} = await start(seed({}));

  await quiet();
  await fault({fail: {'settings.json': [true, true, true, true]}, hold: {'settings.json': [1]}});

  const first = reset();

  await held('settings.json#1');

  const second = reset();

  await settledIn(second, 300);
  await fault({release: 'settings.json#1'});

  assert.deepEqual([(await first).status, (await second).status], [500, 500]);

  const channel = await channelOf();

  assert.equal(channel.configured, true);
  assert.equal(channel.enabled, true);
  assert.equal(channel.secrets.token, true);
  assert.equal(onDisk(data).secrets.token, TOKEN);
  assert.equal(onDisk(data).settings.enabled, true);
});

test('a request that failed with an error does not block the next one for more than the turn limit', async () => {
  await start(seed({}));
  await quiet();
  await fault({fail: {'settings.json': ['throw']}});

  // The first save raises an error in the middle of its write: its answer is an error, and it never gives the turn back.
  const first = await call('POST', '/channel/save', {id: 'telegram', chat: '777'});

  assert.notEqual(first.status, 200);

  // The next request comes 3 s later and waits; at 5 s after the failed one the turn is taken over, and not only at 5 s
  // after the next one came.
  await advanceClock(seconds(3));

  const next = call('POST', '/channel/save', {id: 'telegram', chat: '888'});

  assert.equal(await settledIn(next, 300), null, 'the turn of the failed request was not respected at all');
  await advanceClock(seconds(3));

  assert.equal((await next).status, 200);
  assert.equal((await channelOf()).chat, '888');
});
