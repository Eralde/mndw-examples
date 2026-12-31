// Events of the bus to messages: which kind the person asked for, what is told once, what goes in one message, and
// where the reading starts again after a restart. The bus is the stub of stub-events.lua; the sends are the stub
// notify.sh, so the text of every message can be read back.
import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';

import {
  advanceClock,
  advanceUntil,
  bus,
  call,
  eventId,
  logOf,
  readState,
  seconds,
  sleep,
  stub,
  waitUntil,
} from './lib.js';
import {documents, readDocument} from './host.js';
import {channelOf, cleanup, counted, forget, logged, restart, seed, start, textOf} from './support.js';

afterEach(cleanup);

const ALL = {
  restart: {on: true},
  connection: {on: true},
  extenders: {on: true},
  storage: {on: true},
  'plugin-failed': {on: true},
  'mndw-updated': {on: true},
  notices: {on: true, level: 'all'},
  clients: {on: true, random: true},
};

const REBOOT = {version: '0.9.0', device_rebooted: true, device_uptime_ms: 125_000};
const STARTED = {id: eventId(500), ts: -30_000, topic: 'daemon.started', source: 'internal', payload: REBOOT};

/** Starts the plugin with Telegram on and the given kinds chosen; a plugin that ran before has `state`. */
const begin = (kinds, {state, language = 'en', extra = {}} = {}) =>
  start(seed({...(state === undefined ? {} : {'state.json': state}), ...extra}, ['telegram'], language, kinds));

const counters = async () => (await call('GET', '/diagnostics')).body.counters;

/** Waits until the plugin has read this many events of the bus (the ones it skipped as seen do not count). */
const read = (count) =>
  waitUntil(
    `${count} events read`,
    async () => (await counters()).events,
    (value) => value >= count,
  );

/**
 * Lets a bundle's half minute pass, and waits until `sends` messages have gone out in all (the clock moves in steps,
 * and the sender may need more of it between two messages).
 */
const closeBundle = (sends) =>
  advanceUntil(`${sends} sends`, () => stub.count() >= sends, {upToMs: seconds(31), stepMs: seconds(5)});

/** Moves the clock a given time in steps, for a test that proves that something does not come: nothing is waited for. */
const passTime = async (ms, stepMs = seconds(5)) => {
  for (let moved = 0; moved < ms; moved += stepMs) {
    await advanceClock(Math.min(stepMs, ms - moved));
    await sleep(40);
  }
};

/** Waits until the plugin has subscribed once. */
const subscribed = async () => {
  await waitUntil('a subscription', async () => (await bus.calls()).subscriptions.length, (count) => count >= 1);

  return bus.calls();
};

test('the plugin subscribes to the roots it has texts for, and with no cursor reads only what comes', async () => {
  await begin({});

  const calls = await subscribed();

  assert.deepEqual(calls.subscriptions, [{
    topics: ['wan', 'mws', 'storage', 'plugin', 'daemon', 'net'],
    after: null,
  }]);
});

test('every kind is off until chosen: an event of an unchosen kind is not told', async () => {
  await begin({});
  await subscribed();
  await bus.send('storage.low', {path: '/opt', available_bytes: 1_000_000, threshold_bytes: 5_242_880});
  await read(1);
  await passTime(seconds(91));

  assert.equal(stub.count(), 0);
  assert.equal((await counters()).unknown, 0);
});

test('an event of a chosen kind is told in the language of the page, and the same kind of another is not', async () => {
  await begin({storage: {on: true}}, {language: 'ru'});
  await subscribed();
  await bus.send('storage.low', {path: '/opt', available_bytes: 4_404_019, threshold_bytes: 5_242_880});
  await bus.send('mws.extender_disconnected', {mac: 'aa:bb', name: 'Hall'});
  await read(2);
  await closeBundle(1);

  assert.deepEqual((await stub.waitFor(1)).map(textOf), [
    'На накопителе устройства (/opt) осталось мало места: свободно 4,2 МБ.',
  ]);
});

test('lines that come within half a minute go in one message, ten at most', async () => {
  await begin({extenders: {on: true}});
  await subscribed();

  for (let index = 1; index <= 3; index += 1) {
    await bus.send('mws.extender_added', {cid: 'c', mac: `aa:0${index}`, name: `Extender ${index}`});
  }

  await read(3);
  await closeBundle(1);
  assert.equal(
    (await stub.waitFor(1))[0].body.text,
    'Extender added to the system: Extender 1.\nExtender added to the system: Extender 2.\n'
      + 'Extender added to the system: Extender 3.',
  );
});

const NETWORK = {connection: {on: true}, extenders: {on: true}};
const WIRE = {interface: 'ppp0'};
const FAIL = () => stub.reply('default', {exit: 4});
const WORK = () => stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});

/** Lets the plugin do what it can before the clock is moved again (a send that was started finishes). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

/** The texts sent after the first `before` sends. */
const toldAfter = (before) => stub.all().slice(before).map(textOf);

test('a break is told as one line, also one of 4 seconds, and one shorter than a second is 1 s, never 0', async () => {
  await begin({connection: {on: true}});
  await subscribed();
  // A change of the DNS server: down, and up again 4 seconds later.
  await bus.send('wan.disconnected', WIRE, {ago: 4});
  await bus.send('wan.connected', {...WIRE, address: '10.0.0.2'});
  await read(2);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), [
    'The connection to the provider was down for 4 s and is back: ppp0.',
  ]);

  await bus.send('wan.disconnected', WIRE);
  await bus.send('wan.connected', {...WIRE, address: '10.0.0.2'});
  await read(4);
  await closeBundle(2);
  assert.equal(
    (await stub.waitFor(2))[1].body.text,
    'The connection to the provider was down for 1 s and is back: ppp0.',
  );
});

test('a long break: the loss still waits for the network, so only the return is sent, with the length, and the other lines stay', async () => {
  await begin(NETWORK);
  await subscribed();
  FAIL();
  await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:01', name: 'Hall'});
  await bus.send('wan.disconnected', WIRE);
  await read(2);
  await closeBundle(1);
  await stub.waitFor(1);
  await passTime(seconds(720), seconds(60));
  WORK();

  const before = stub.count();

  await bus.send('wan.connected', {...WIRE, address: '10.0.0.2'});
  await read(3);
  await closeBundle(before + 1);
  // The messages go one at a time, more than a second apart.
  await advanceUntil(
    'the other line is told',
    () => toldAfter(before).join('\n').includes('Hall') && toldAfter(before).join('\n').includes('away for'),
    {upToMs: seconds(10)},
  );

  const told = toldAfter(before).join('\n');

  assert.ok(!told.includes('is down'), told);
  assert.ok(
    told.includes('The connection to the provider is up: ppp0, address 10.0.0.2. It was away for 12 min.'),
    told,
  );
  assert.ok(told.includes('Hall'), told);
});

test('the network is back and the return still waits in its bundle: the loss is not sent in the meantime', async () => {
  await begin({connection: {on: true}});
  await subscribed();
  FAIL();
  await bus.send('wan.disconnected', WIRE);
  await read(1);
  await closeBundle(1);

  // The retry is planned: the clock goes to five seconds before it, and the return comes then.
  const planned = await waitUntil(
    'a retry is planned',
    () => channelOf(),
    (channel) => channel.nextTryAt !== undefined,
  );

  await passTime(seconds(planned.nextTryAt - (await readState()).now - 5));
  WORK();

  const before = stub.count();

  await bus.send('wan.connected', {...WIRE, address: '10.0.0.2'});
  await read(2);
  // The channel would try again now (the network is back), and must wait for the half minute of the return.
  await passTime(seconds(10));
  await passTime(seconds(25));
  await waitUntil('the return is sent', async () => stub.count(), (count) => count > before);
  await settle();
  assert.equal(stub.count() - before, 1, toldAfter(before).join('|'));
  assert.ok(!toldAfter(before)[0].includes('is down'), toldAfter(before)[0]);
});

test('each channel pairs by itself: where the loss was sent both come, where it waits only the return', async () => {
  await start(seed({}, ['telegram', 'ntfy'], 'en', {connection: {on: true}}));
  await subscribed();
  // The first send, to Telegram, fails: the loss waits there. Ntfy takes it.
  stub.reply('1', {exit: 4});
  await bus.send('wan.disconnected', WIRE);
  await read(1);
  await closeBundle(2);
  await waitUntil('a retry is planned', () => channelOf(), (channel) => channel.nextTryAt !== undefined);
  await passTime(seconds(5), seconds(1));

  // The loss was told at the time of its event (the clock was at zero then): the break is as long as the clock says.
  const back = (await readState()).now;

  await bus.send('wan.connected', {...WIRE, address: '10.0.0.2'});
  await read(2);
  await closeBundle(4);

  const sent = stub.all().map((
    one,
  ) => [one.url.includes('ntfy') ? 'ntfy' : 'telegram', one.body.text ?? one.body.message]);

  assert.deepEqual(sent.filter(([channel]) => channel === 'telegram').map(([, text]) => text), [
    'The connection to the provider is down: ppp0.',
    `The connection to the provider was down for ${Math.round(back)} s and is back: ppp0.`,
  ]);
  assert.deepEqual(sent.filter(([channel]) => channel === 'ntfy').map(([, text]) => text), [
    'The connection to the provider is down: ppp0.',
    'The connection to the provider is up: ppp0, address 10.0.0.2.',
  ]);
});

test('a loss that waits over a restart of the plugin is still paired with its return', async () => {
  const first = await begin({connection: {on: true}});

  await subscribed();
  FAIL();
  await bus.send('wan.disconnected', WIRE);
  await read(1);
  await closeBundle(1);
  await stub.waitFor(1);
  await settle();
  await restart(first);
  await subscribed();
  await settle();
  WORK();

  const before = stub.count();

  await bus.send('wan.connected', WIRE, {ago: -40});
  await waitUntil('read', async () => (await counters()).events, (value) => value >= 1);
  await advanceUntil('the return is sent', () => stub.count() > before, {upToMs: seconds(700), stepMs: seconds(5)});
  await settle();
  assert.ok(!toldAfter(before).join('\n').includes('is down'), toldAfter(before).join('|'));
  assert.ok(toldAfter(before).length >= 1, 'the return was not told');
  // The loss kept the time of its event over the restart, so the return knows how long the break was.
  assert.ok(toldAfter(before).join('\n').includes('was down for 40 s and is back: ppp0'), toldAfter(before).join('|'));
});

test('an event stamped by a clock that was not set yet is told when the clock is set, with no age', async () => {
  await begin({restart: {on: true}, extenders: {on: true}});
  await subscribed();
  // The device sets its clock (2027) after the event was stamped with 1970.
  await advanceClock(seconds(1_800_000_000));
  await bus.push({
    event: {id: eventId(600), ts: 40_000, topic: 'daemon.started', source: 'internal', payload: REBOOT},
  }, {
    event: {
      id: eventId(601),
      ts: 41_000,
      topic: 'mws.extender_added',
      source: 'internal',
      payload: {cid: 'c', mac: 'aa:01', name: 'Hall'},
    },
  });
  await read(2);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), [
    'The device test-device restarted.\nExtender added to the system: Hall.',
  ]);
  assert.equal((await counters()).expired, 0);
});

// The return of the internet is never told, but it is as good a sign that the network is back as the connection is.
for (const topic of ['wan.connected', 'wan.internet_restored']) {
  test(`${topic} lets a channel that waits for the network try at once, and tells nothing`, async () => {
    await begin({extenders: {on: true}});
    await subscribed();
    FAIL();
    await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:01', name: 'Hall'});
    await read(1);
    await closeBundle(1);
    await stub.waitFor(1);
    await settle();
    WORK();
    // The next try is a long way off, and the kinds that tell about the network are off.
    await bus.send(topic, WIRE);
    await read(2);
    await waitUntil('a second try', async () => stub.count(), (count) => count >= 2);
    assert.equal(stub.sent(2).body.text, 'Extender added to the system: Hall.');
    await passTime(seconds(35));
    assert.equal(stub.count(), 2, 'something was told about the return');
  });
}

test('events that come in one go go in messages of ten lines at most', async () => {
  await begin({extenders: {on: true}});
  await subscribed();
  await bus.push(...Array.from({length: 40}, (_, index) => ({
    event: {
      id: eventId(700 + index),
      ts: 0,
      topic: 'mws.extender_added',
      source: 'internal',
      payload: {cid: 'c', mac: `aa:${String(index).padStart(2, '0')}`, name: `E${index}`},
    },
  })));
  await read(40);
  // The messages go one at a time, more than a second apart: the clock moves in steps of a second until all are out.
  await advanceUntil('four messages', () => stub.count() >= 4, {upToMs: seconds(60)});

  const sent = stub.all().map(textOf);

  assert.ok(sent.every((text) => text.split('\n').length <= 10), sent.map((text) => text.split('\n').length).join(','));
  assert.equal(sent.join('\n').split('\n').length, 40);
});

test('a message fits in what a chat takes: ten long notices are told in more than one, none cut and none lost', async () => {
  await begin({notices: {on: true, level: 'all'}, storage: {on: true}});
  await subscribed();
  await bus.send('storage.low', {path: '/opt', available_bytes: 1000});

  for (let index = 0; index < 9; index += 1) {
    await bus.send('plugin.notice', {
      plugin: 'loud',
      key: `k${index}`,
      level: 'error',
      text: `${index} ${'x'.repeat(490)}`,
    });
  }

  await read(10);
  // The messages go one at a time, more than a second apart: the clock moves in steps of a second until all are out.
  await advanceUntil('three messages', () => stub.count() >= 3, {upToMs: seconds(60)});

  const sent = stub.all().map(textOf);

  assert.ok(sent.every((text) => text.length <= 3000), sent.map((text) => text.length).join(','));
  assert.equal(sent.join('\n').split('\n').length, 10);
  assert.equal((await counters()).dropped, 0);
});

test('the stamp of a restart read as the plugin starts is of this run, so it is not thrown away when the clock is set', async () => {
  const first = await begin({restart: {on: true}}, {
    state: {cursor: eventId(1)},
    extra: {'stub-ring.json': {events: [STARTED]}},
  });

  FAIL();
  await subscribed();
  await closeBundle(1);
  await stub.waitFor(1);

  const item = readDocument(first.data, 'queue.json').telegram[0];

  assert.equal(typeof item.lines[0].boot, 'string');
  assert.equal(typeof item.lines[0].up, 'number');
});

test('an event of more than a day ago is not told as news, and a restart of it is not told "2 min ago"', async () => {
  await begin({restart: {on: true}, extenders: {on: true}}, {
    state: {cursor: eventId(1)},
    extra: {'stub-ring.json': {events: [{...STARTED, id: eventId(501), ts: -2 * 86_400_000}]}},
  });
  await subscribed();
  await bus.send('mws.extender_disconnected', {mac: 'aa', name: 'Hall'}, {ago: 2 * 86_400});
  await bus.send('mws.extender_disconnected', {mac: 'bb', name: 'Attic'}, {ago: 3 * 3600});
  await read(3);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['Extender disconnected: Attic. (3 h ago)']);
});

test('a plugin that was removed leaves the list of those that wrote', async () => {
  await begin({notices: {on: true, level: 'all'}});
  await subscribed();
  await bus.send('plugin.notice', {plugin: 'gone-plugin', key: 'k', level: 'error', text: 'Failed'});
  await read(1);
  await waitUntil(
    'listed',
    async () => (await call('GET', '/state')).body.noticePlugins.length,
    (count) => count === 1,
  );
  await bus.send('plugin.removed', {name: 'gone-plugin'});
  await read(2);
  await waitUntil('gone', async () => (await call('GET', '/state')).body.noticePlugins.length, (count) => count === 0);
});

const DAMAGED = {
  'kinds null': {'settings.json': {kinds: null, restartNotice: true}},
  'kinds list': {'settings.json': {kinds: [], restartNotice: true}},
  'kinds text': {'settings.json': {kinds: 'x', restartNotice: true}},
  'kinds parts': {'settings.json': {kinds: {notices: null, clients: 5, restart: [], storage: {on: 1}}}},
  'plugins list': {'settings.json': {kinds: {notices: {on: true, plugins: [false], level: 3}}}},
  'settings list': {'settings.json': []},
  'settings null': {'settings.json': null},
  'state null': {'state.json': null},
  'state parts': {'state.json': {cursor: 5, noticePlugins: [1, {label: 2}], counters: {sent: 'x'}}},
  'state channels': {'state.json': {channels: {telegram: 5}}},
  'state channels null': {'state.json': {channels: {telegram: null}, noticePlugins: null, counters: null}},
  'queue': {
    'queue.json': {
      telegram: [
        {kind: 'events', at: 1, lines: [{key: 'x'}, 5, null, {key: 'message.gone', at: 1, values: null}]},
        null,
        {kind: 'events', at: 2},
      ],
    },
  },
};

for (const [name, documentsToSeed] of Object.entries(DAMAGED)) {
  test(`a damaged document does not stop the plugin: ${name}`, async () => {
    await start(documentsToSeed);
    assert.equal((await call('GET', '/state')).status, 200);
  });
}

test('the eleventh line starts a new message, and the tenth closes the first at once', async () => {
  await begin({extenders: {on: true}});
  await subscribed();

  for (let index = 1; index <= 11; index += 1) {
    await bus.send('mws.extender_added', {cid: 'c', mac: `aa:${String(index).padStart(2, '0')}`, name: `E${index}`});
  }

  await read(11);
  await advanceUntil('the first message', () => stub.count() >= 1, {upToMs: seconds(5), stepMs: 500});

  const first = (await stub.waitFor(1))[0].body.text.split('\n');

  assert.equal(first.length, 10);
  assert.equal(first[9], 'Extender added to the system: E10.');
  await closeBundle(2);
  assert.equal((await stub.waitFor(2))[1].body.text, 'Extender added to the system: E11.');
});

test('the same thing happening again within ten minutes is told once, and a change in between is not a repeat', async () => {
  await begin({extenders: {on: true}});
  await subscribed();

  await bus.send('mws.extender_disconnected', {mac: 'aa:bb', name: 'Hall'});
  await bus.send('mws.extender_disconnected', {mac: 'aa:bb', name: 'Hall'});
  await read(2);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['Extender disconnected: Hall.']);
  assert.equal((await counters()).repeats, 1);

  // Back and gone again: each is news, or the person would think it is back when it is not.
  await bus.send('mws.extender_connected', {mac: 'aa:bb', name: 'Hall'});
  await bus.send('mws.extender_disconnected', {mac: 'aa:bb', name: 'Hall'});
  await read(4);
  await closeBundle(2);
  assert.deepEqual((await stub.waitFor(2)).map(textOf), [
    'Extender disconnected: Hall.',
    'Extender connected: Hall.\nExtender disconnected: Hall.',
  ]);

  // Ten minutes after the first it is told again.
  await passTime(seconds(600), seconds(60));
  await bus.send('mws.extender_disconnected', {mac: 'aa:bb', name: 'Hall'});
  await bus.send('mws.extender_connected', {mac: 'cc:dd', name: 'Attic'});
  await read(6);
  await closeBundle(3);
  assert.equal((await stub.waitFor(3))[2].body.text, 'Extender disconnected: Hall.\nExtender connected: Attic.');
});

test('the same event is read once, however often the bus shows it', async () => {
  await begin({extenders: {on: true}});
  await subscribed();

  const event = await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:bb', name: 'Hall'});

  await bus.push({event}, {event});
  await read(1);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['Extender added to the system: Hall.']);
  assert.equal((await counters()).events, 1);
});

test('a topic the plugin has no text for is counted and never told, and what is known and quiet is not counted', async () => {
  await begin(ALL);
  await subscribed();
  await bus.send('plugin.new_thing', {name: 'x'});
  await bus.send('storage.something_else', {});
  await bus.send('mws.session_up', {cid: 'c', mac: 'aa:bb'});
  await bus.send('plugin.installed', {name: 'x', version: '1'});
  await bus.send('net.dhcp_lease', {hostname: 'x'});
  await bus.send('daemon.stopping', {reason: 'shutdown'});
  await bus.send('wan.internet_lost', {});
  await bus.send('wan.internet_restored', {down_ms: 5000});
  await read(8);
  await passTime(seconds(31));

  assert.equal((await counters()).unknown, 2);
  assert.equal(stub.count(), 0);
});

test('a restart of the device is told once: not again when the service shows it again, nor after a restart of the plugin', async () => {
  const first = await begin({restart: {on: true}, extenders: {on: true}}, {
    state: {cursor: eventId(1)},
    extra: {'stub-ring.json': {events: [STARTED]}},
  });

  // The cursor is not in the ring: the service says `resync` and gives the ring, and the restart is in it.
  await closeBundle(1);
  assert.deepEqual(
    (await stub.waitFor(1)).map(textOf),
    ['The device test-device restarted 3 min ago.'],
    logOf(),
  );
  await counted(first.data, (written) => written.sent >= 1);
  await waitUntil(
    'the cursor is kept',
    async () => readDocument(first.data, 'state.json').cursor,
    (cursor) => cursor === STARTED.id,
  );

  // The service shows the same event again after a resync.
  await bus.push({resync: true}, {event: STARTED});
  await bus.send('plugin.started', {name: 'x'});
  await read(2);
  await passTime(seconds(31));
  assert.equal(stub.count(), 1, 'the same restart was told twice');

  // A restart of the plugin within the same run of mndwd: the cursor is in the ring, nothing is new. The extender that
  // comes after it is read after everything the ring gave, so what it is told with shows what the ring made of it.
  await waitUntil(
    'the sent message left the queue',
    async () => documents(first.data).includes('queue.json'),
    (waits) => !waits,
  );
  await restart(first);
  assert.equal((await subscribed()).subscriptions[0].after, STARTED.id);
  await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:01', name: 'Hall'});
  await closeBundle(2);
  assert.deepEqual((await stub.waitFor(2)).map(textOf).slice(1), ['Extender added to the system: Hall.'], logOf());
  assert.equal(stub.count(), 2, 'a restart of the plugin told the restart of the device again');
});

test('a plugin that never ran before tells nothing old: with no cursor the subscription is live only', async () => {
  await begin({restart: {on: true}, extenders: {on: true}}, {extra: {'stub-ring.json': {events: [STARTED]}}});
  await subscribed();
  await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:01', name: 'Hall'});
  await read(1);
  await closeBundle(1);
  // What comes is read after what the ring held, so if the ring had been given, it would be in this message.
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['Extender added to the system: Hall.']);
  assert.equal(stub.count(), 1);
  assert.equal((await bus.calls()).subscriptions[0].after, null);
});

test('a cursor that the ring no longer holds: everything the ring holds is read, oldest first, and told', async () => {
  const added = (n) => ({
    id: eventId(600 + n),
    ts: -10_000,
    topic: 'mws.extender_added',
    source: 'internal',
    payload: {cid: 'c', mac: `aa:0${n}`, name: `E${n}`},
  });

  await begin({extenders: {on: true}}, {
    state: {cursor: eventId(1)},
    extra: {'stub-ring.json': {events: [added(1), added(2)]}},
  });
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), [
    'Extender added to the system: E1.\nExtender added to the system: E2.',
  ]);
  assert.equal((await bus.calls()).subscriptions[0].after, eventId(1));
});

test('a restart that comes after the first reading is told', async () => {
  await begin({restart: {on: true}});
  await subscribed();
  await bus.send('daemon.started', REBOOT);
  await bus.send('daemon.started', {version: '0.9.0'}, {id: eventId(900)});
  await read(2);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['The device test-device restarted 2 min ago.']);
});

test('how far the bus was read is kept, and the subscription after a restart starts from there', async () => {
  const first = await begin({});

  await subscribed();

  const last = await bus.send('plugin.started', {name: 'x'});

  await read(1);
  // Nothing was told, so the cursor may wait for the next minute; it is written then, and not before.
  await settle();
  await advanceClock(seconds(30));
  assert.ok(!documents(first.data).includes('state.json'), 'the state was written for an event nobody is told about');
  await advanceUntil(
    'the cursor is written',
    () => documents(first.data).includes('state.json') && readDocument(first.data, 'state.json').cursor === last.id,
    {upToMs: seconds(61), stepMs: seconds(1)},
  );

  await restart(first);
  assert.equal((await subscribed()).subscriptions[0].after, last.id);
});

test('a line that waits in a bundle is not passed by the cursor, so a restart reads it again', async () => {
  const first = await begin({extenders: {on: true}});

  await subscribed();

  const before = await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:01', name: 'One'});

  await read(1);
  await closeBundle(1);
  await stub.waitFor(1);

  await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:02', name: 'Two'});
  await read(2);
  await bus.send('plugin.started', {name: 'x'});
  await read(3);
  // The minute of the state passes in one step: nothing is waited for, the state is read as it stays.
  await advanceClock(seconds(61));
  await waitUntil('the state is written', async () => documents(first.data).includes('state.json'), Boolean);
  assert.equal(readDocument(first.data, 'state.json').cursor, before.id);
});

test('a resync in the middle of the stream is logged, and the stream goes on', async () => {
  await begin({extenders: {on: true}});
  await subscribed();
  await bus.push({resync: true});
  await logged('the cursor is not in the ring');
  await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:bb', name: 'Hall'});
  await read(1);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['Extender added to the system: Hall.']);
});

test('a subscription that the host closes is made again after a minute, from the cursor', async () => {
  await begin({extenders: {on: true}});
  await subscribed();
  const added = await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:bb', name: 'Hall'});

  await read(1);
  await closeBundle(1);
  await stub.waitFor(1);
  await bus.push({closed: true});
  await logged('the subscription was closed');
  await settle();
  await advanceClock(seconds(59));
  assert.equal((await bus.calls()).subscriptions.length, 1, 'it subscribed again before the minute was over');
  await advanceUntil(
    'a second subscription',
    async () => (await bus.calls()).subscriptions.length >= 2,
    {upToMs: seconds(62), stepMs: seconds(1)},
  );

  const calls = await bus.calls();

  assert.equal(calls.subscriptions[1].after, added.id);
});

test('a subscription that is refused is tried again, and a plugin that is not approved is waited for longer', async () => {
  await begin({}, {extra: {'stub-ring.json': {refuse: ['not_permitted', 'limit']}}});
  await logged('could not subscribe: not_permitted');
  await settle();
  await advanceClock(seconds(599));
  assert.ok(!logOf().includes('could not subscribe: limit'), 'a plugin that is not approved was tried again too soon');
  await advanceUntil(
    'the second refusal',
    () => logOf().includes('could not subscribe: limit'),
    {upToMs: seconds(700), stepMs: seconds(5)},
  );
  await advanceUntil(
    'a subscription',
    async () => (await bus.calls()).subscriptions.length >= 3,
    {upToMs: seconds(130), stepMs: seconds(5)},
  );
  assert.equal((await call('GET', '/diagnostics')).body.bus, 'ok');
});

test('a message that waited for the network says how late it is, and one that did not says nothing', async () => {
  await begin({extenders: {on: true}}, {});
  await subscribed();
  stub.reply('default', {exit: 4});
  await bus.send('mws.extender_disconnected', {mac: 'aa:bb', name: 'Hall'});
  await read(1);
  await closeBundle(1);
  assert.equal((await stub.waitFor(1))[0].body.text, 'Extender disconnected: Hall.');

  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
  await waitUntil('a retry is planned', () => channelOf(), (channel) => channel.nextTryAt !== undefined);
  // The age is the point: the time passes at once, and a retry that was armed late is reached by small steps.
  await advanceUntil('sent again', () => stub.count() >= 2, {jumpMs: seconds(600), upToMs: seconds(650),
    stepMs: seconds(5)});
  assert.equal(stub.sent(2).body.text, 'Extender disconnected: Hall. (10 min ago)');
});

test('a message of a plugin: its level and its plugin are chosen, and a plugin is listed after its first message', async () => {
  await begin({notices: {on: true, level: 'warning'}});
  await subscribed();

  const notice = (plugin, level, text, extra = {}) => ({plugin, label: extra.label, key: 'k', level, text, ...extra});

  await bus.send('plugin.notice', notice('device-backup', 'info', 'Copy saved', {label: 'Backup'}));
  await bus.send('plugin.notice', notice('device-backup', 'error', 'Copy not saved: no disk', {label: 'Backup'}));
  await bus.send('plugin.notice', notice('other-plugin', 'warning', 'Slow disk'));
  await read(3);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['Backup: Copy not saved: no disk\nother-plugin: Slow disk']);

  const state = await readState();

  assert.deepEqual(state.noticePlugins, [
    {id: 'device-backup', label: 'Backup', on: true},
    {id: 'other-plugin', label: 'other-plugin', on: true},
  ]);

  await call('POST', '/settings', {kinds: {notices: {plugins: {'device-backup': false}}}});
  assert.equal((await readState()).noticePlugins[0].on, false);
  await bus.send('plugin.notice', notice('device-backup', 'error', 'Again', {label: 'Backup', key: 'other'}));
  await bus.send('plugin.notice', notice('other-plugin', 'error', 'Broken', {key: 'other'}));
  await read(5);
  await closeBundle(2);
  assert.equal((await stub.waitFor(2))[1].body.text, 'other-plugin: Broken');
});

test('a message of a plugin in two languages is told in the language of the page', async () => {
  await begin({notices: {on: true, level: 'all'}}, {language: 'ru'});
  await subscribed();
  await bus.send('plugin.notice', {
    plugin: 'device-backup',
    label: 'Бэкап',
    key: 'k',
    level: 'error',
    text: 'Copy not saved',
    texts: {ru: 'Копия не сохранена', en: 'Copy not saved'},
  });
  await read(1);
  await closeBundle(1);
  assert.equal((await stub.waitFor(1))[0].body.text, 'Бэкап: Копия не сохранена');
});

test('a new client with a random address is told only when the person asked for those too', async () => {
  await begin({clients: {on: true, random: false}});
  await subscribed();
  await bus.send('net.client_new', {mac: 'aa:bb:cc', random_mac: true, ip: '192.168.1.9', link: 'wifi'});
  await bus.send('net.client_new', {mac: 'dd:ee:ff', name: 'Laptop', ip: '192.168.1.10', link: 'wifi'});
  await read(2);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), [
    'New client on the network: Laptop, 192.168.1.10, dd:ee:ff.',
  ]);

  await call('POST', '/settings', {kinds: {clients: {random: true}}});
  await bus.send('net.client_new', {mac: 'aa:bb:cd', random_mac: true, link: 'wifi'});
  await read(3);
  await closeBundle(2);
  assert.equal((await stub.waitFor(2))[1].body.text, 'New client on the network: aa:bb:cd.');
});

test('new clients that come within half a minute go in one message, a part that is unknown takes its comma along', async () => {
  await begin({clients: {on: true}});
  await subscribed();
  await bus.send('net.client_new', {mac: 'aa:01', name: 'Laptop', ip: '192.168.1.10', link: 'wifi'});
  await bus.send('net.client_new', {mac: 'aa:02', ip: '192.168.1.11', link: 'wifi'});
  await bus.send('net.client_new', {mac: 'aa:03', name: 'Printer', link: 'cable'});
  await bus.send('net.client_new', {mac: 'aa:04', link: 'wifi'});
  await read(4);
  await closeBundle(1);

  assert.deepEqual((await stub.waitFor(1)).map(textOf), [[
    'New client on the network: Laptop, 192.168.1.10, aa:01.',
    'New client on the network: 192.168.1.11, aa:02.',
    'New client on the network: Printer, aa:03.',
    'New client on the network: aa:04.',
  ].join('\n')]);
});

test('a client with a random address that is not asked for is dropped before the bundle and before the repeats', async () => {
  await begin({clients: {on: true, random: false}});
  await subscribed();

  for (let index = 10; index < 22; index += 1) {
    await bus.send('net.client_new', {mac: `ee:${index}`, random_mac: true, link: 'wifi'});
  }

  await bus.send('net.client_new', {mac: 'aa:01', name: 'Laptop', link: 'wifi'});
  await read(13);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['New client on the network: Laptop, aa:01.']);
  assert.equal((await counters()).repeats, 0);

  // The dropped address was not noted as told: asked for later, the same client is told within the ten minutes.
  await call('POST', '/settings', {kinds: {clients: {random: true}}});
  await bus.send('net.client_new', {mac: 'ee:10', random_mac: true, link: 'wifi'});
  await read(14);
  await closeBundle(2);
  assert.deepEqual((await stub.waitFor(2)).map(textOf).slice(1), ['New client on the network: ee:10.']);
  assert.equal((await counters()).repeats, 0);
});

test('the name of a client comes from a stranger: it is sent as one line of plain text, cut at 100 characters', async () => {
  await begin({clients: {on: true, random: true}});
  await subscribed();
  await bus.send('net.client_new', {
    mac: 'aa:01',
    name: `<b>Max</b>\n[x](http://e.test) *a*\u2028${'x'.repeat(300)}`,
    ip: '192.168.1.10',
    link: 'wifi',
  });
  await read(1);
  await closeBundle(1);

  const [sent] = await stub.waitFor(1);

  // The first 34 characters of the name are the markup and its spaces; the hundredth ends the name.
  assert.equal(
    sent.body.text,
    `New client on the network: <b>Max</b> [x](http://e.test) *a* ${'x'.repeat(66)}, 192.168.1.10, aa:01.`,
  );
  assert.equal('parse_mode' in sent.body, false, 'no markup mode: Telegram shows the text as it is');
});

test('settings saved before the new clients existed leave them off, and settings with them on are kept', async () => {
  const first = await begin({extenders: {on: true}});

  await subscribed();
  assert.deepEqual((await readState()).kinds.clients, {on: false, random: false});
  await bus.send('net.client_new', {mac: 'aa:01', name: 'Laptop', link: 'wifi'});
  await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:02', name: 'Hall'});
  await read(2);
  await closeBundle(1);
  assert.deepEqual((await stub.waitFor(1)).map(textOf), ['Extender added to the system: Hall.']);

  await first.host.stop();
  forget(first);

  await begin({extenders: {on: true}, clients: {on: true, random: true}});
  assert.deepEqual((await readState()).kinds.clients, {on: true, random: true});
});

test('with no channel on, nothing is queued and the cursor still moves', async () => {
  const first = await start({
    'settings.json': {language: 'en', kinds: {extenders: {on: true}}, channels: {}},
  });

  await subscribed();

  const added = await bus.send('mws.extender_added', {cid: 'c', mac: 'aa:bb', name: 'Hall'});

  await read(1);
  await passTime(seconds(31));
  await logged('events: 1 lines for 0 channels');
  await waitUntil(
    'the cursor is written',
    async () => documents(first.data).includes('state.json') && readDocument(first.data, 'state.json').cursor,
    (cursor) => cursor === added.id,
  );
  assert.ok(!documents(first.data).includes('queue.json'));
  assert.equal(stub.count(), 0);
});

test('settings of version 0.1: a stored restart switch that was on stays on, anything else is off', async () => {
  const on = await start({'settings.json': {language: 'en', restartNotice: true, channels: {}}});

  assert.equal((await readState()).kinds.restart.on, true);
  assert.equal((await readState()).kinds.connection.on, false);

  await on.host.stop();
  await start({'settings.json': {language: 'en', restartNotice: false, channels: {}}});
  assert.equal((await readState()).kinds.restart.on, false);

  await start({'settings.json': {language: 'en', channels: {}}});
  assert.equal((await readState()).kinds.restart.on, false);

  // Once the new settings are stored, they are what counts.
  await start({'settings.json': {language: 'en', restartNotice: true, kinds: {restart: {on: false}}, channels: {}}});
  assert.equal((await readState()).kinds.restart.on, false);
});

test('a stored setting of the kind that was removed is read without an error and forgotten', async () => {
  const first = await start({
    'settings.json': {language: 'en', kinds: {connection: {on: true}, internet: {on: true}}, channels: {}},
  });

  const state = await readState();

  assert.equal(state.kinds.connection.on, true);
  assert.equal(state.kinds.internet, undefined);

  assert.equal((await call('POST', '/settings', {kinds: {connection: {on: true}}})).status, 200);
  assert.equal(readDocument(first.data, 'settings.json').kinds.internet, undefined);
});

test('the answers of the page show what the bus gave: the plugin that wrote, with its switch, after a restart too', async () => {
  const first = await begin({notices: {on: true, level: 'all'}});

  await subscribed();
  await bus.send('plugin.notice', {plugin: 'device-backup', label: 'Backup', key: 'k', level: 'info', text: 'Done'});
  await read(1);
  await waitUntil('the plugin is kept', async () => documents(first.data).includes('state.json'), Boolean);
  await restart(first);
  assert.deepEqual((await readState()).noticePlugins, [{id: 'device-backup', label: 'Backup', on: true}]);
  assert.equal((await channelOf()).enabled, true);
});

// The host stops the plugin by ending its scope, whatever it waits for. That the loops of the reading end on what their
// waits say is checked where the waits are scripted (unit/main.lua); these runs only show that the real host stops.
test('the plugin stops at once while it waits for an event', async () => {
  const current = await begin({extenders: {on: true}});

  await subscribed();

  const stopped = await current.host.stop();

  forget(current);
  assert.equal(stopped.killed, false, 'the host had to be killed: the reading of the bus did not end');
});

test('the plugin stops at once while it waits to subscribe again after the host closed the subscription', async () => {
  const current = await begin({extenders: {on: true}});

  await subscribed();
  await bus.push({closed: true});
  await logged('the subscription was closed');

  const stopped = await current.host.stop();

  forget(current);
  assert.equal(stopped.killed, false, 'the host had to be killed: the pause after `closed` did not end');
});

test('the plugin stops at once while it waits to subscribe again after a refusal', async () => {
  const current = await begin({extenders: {on: true}}, {extra: {'stub-ring.json': {refuse: ['limit']}}});

  await logged('could not subscribe: limit');

  const stopped = await current.host.stop();

  forget(current);
  assert.equal(stopped.killed, false, 'the host had to be killed: the pause after a refusal did not end');
});
