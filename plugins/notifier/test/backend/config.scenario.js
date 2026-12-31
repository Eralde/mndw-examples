// The page's side of the backend: saving a channel, what comes back, the test button and the chat search. The stub
// notify.sh answers the sends (see stub-notify.sh), so every request the plugin builds can be read back.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {NTFY, TELEGRAM, WEBHOOK, call, golden, logOf, readState, saveChannel, stub} from './lib.js';

const SECRETS = [
  '123456:SECRET_telegram_token',
  'secret-topic-name',
  'tk_secret_access_token',
  'hook.test/secret/path',
];

const refused = async (body, expected) => {
  const answer = await call('POST', '/channel/save', body);

  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, {error: 'invalid', ...expected});
};

test('a new device starts with every channel off and empty', async () => {
  const state = await readState();

  assert.equal(state.language, 'en');
  assert.equal(state.restartNotice, undefined);
  assert.deepEqual(Object.keys(state.channels).sort(), ['ntfy', 'telegram', 'webhook']);

  for (const channel of Object.values(state.channels)) {
    assert.equal(channel.enabled, false);
    assert.equal(channel.configured, false);
    assert.equal(channel.waiting, 0);
  }

  assert.equal(state.channels.telegram.api, 'https://api.telegram.org');
  assert.equal(state.channels.ntfy.server, 'https://ntfy.sh');
  golden('state-empty', state);
});

test('a channel that is turned on needs everything it sends with', async () => {
  await refused({id: 'telegram', enabled: true}, {code: 'required', field: 'chat'});
  golden('save-refused', (await call('POST', '/channel/save', {id: 'telegram', enabled: true})).body);
  await refused({id: 'telegram', enabled: true, chat: '4242'}, {code: 'required', field: 'token'});
  await refused({id: 'ntfy', enabled: true}, {code: 'required', field: 'topic'});
  await refused({id: 'webhook', enabled: true}, {code: 'required', field: 'url'});
});

test('a value that does not look right is refused with the field that holds it', async () => {
  await refused({id: 'telegram', chat: 'not a chat'}, {code: 'invalid-chat', field: 'chat'});
  await refused({id: 'telegram', api: 'ftp://x.test'}, {code: 'invalid-address', field: 'api'});
  await refused({id: 'telegram', api: 'https://user:pw@x.test'}, {code: 'invalid-address', field: 'api'});
  await refused({id: 'telegram', proxy: 'socks5://127.0.0.1:1080'}, {code: 'invalid-proxy', field: 'proxy'});
  await refused({id: 'telegram', proxy: 'http://user:pw@proxy.test:3128'}, {code: 'invalid-proxy', field: 'proxy'});
  await refused({id: 'telegram', secrets: {token: 'abc'}}, {code: 'invalid-token', field: 'token'});
  await refused({id: 'ntfy', priority: 9}, {code: 'invalid-priority', field: 'priority'});
  await refused({id: 'ntfy', secrets: {topic: 'has space'}}, {code: 'invalid-topic', field: 'topic'});
  await refused({id: 'webhook', secrets: {url: 'https://hook.test/a', header: 'no colon'}}, {
    code: 'invalid-header',
    field: 'header',
  });
  await refused({id: 'webhook', secrets: {url: 'https://hook.test/a', header: 'X-A: b\nX-B: c'}}, {
    code: 'invalid-header',
    field: 'header',
  });
  await refused({id: 'webhook', label: ''}, {code: 'invalid-label', field: 'label'});
  assert.equal((await call('POST', '/channel/save', {id: 'sms'})).status, 404);
  assert.equal((await call('POST', '/channel/save', null)).status, 400);
});

test('a saved channel reports that its secrets are set, and never what they are', async () => {
  await saveChannel('telegram', TELEGRAM);
  await saveChannel('ntfy', NTFY);
  await saveChannel('webhook', WEBHOOK);

  const text = JSON.stringify((await call('GET', '/state')).body);
  const state = JSON.parse(text);

  assert.deepEqual(state.channels.telegram.secrets, {token: true});
  assert.deepEqual(state.channels.ntfy.secrets, {topic: true, token: true});
  assert.deepEqual(state.channels.webhook.secrets, {url: true, header: true});
  assert.equal(state.channels.telegram.configured, true);

  for (const secret of SECRETS) {
    assert.ok(!text.includes(secret), `the state shows ${secret}`);
  }

  golden('state-configured', state);

  const diagnosticsAnswer = (await call('GET', '/diagnostics')).body;
  const diagnostics = JSON.stringify(diagnosticsAnswer);

  // The memory use differs from run to run.
  golden('diagnostics', {...diagnosticsAnswer, counters: {...diagnosticsAnswer.counters, rssKb: 0}});

  for (const secret of SECRETS) {
    assert.ok(!diagnostics.includes(secret), `the diagnostics show ${secret}`);
  }
});

test('a save that leaves a secret out, or sends it empty, keeps it', async () => {
  await saveChannel('ntfy', {priority: 5});

  assert.deepEqual((await readState()).channels.ntfy.secrets, {topic: true, token: true});

  await saveChannel('ntfy', {priority: NTFY.priority});
  await saveChannel('ntfy', {secrets: {token: ''}});

  assert.deepEqual((await readState()).channels.ntfy.secrets, {topic: true, token: true});
});

test('a new address or a new proxy asks for every secret again, so a token cannot be sent somewhere new', async () => {
  await refused({id: 'telegram', api: 'https://bot-api.other.test'}, {code: 'secret-required', field: 'token'});
  await refused({id: 'ntfy', server: 'https://ntfy.other.test', secrets: {topic: 'secret-topic-name'}}, {
    code: 'secret-required',
    field: 'token',
  });
  await refused({id: 'webhook', secrets: {url: 'https://hook.other.test/x'}}, {
    code: 'secret-required',
    field: 'header',
  });

  // A proxy sees the whole request of a plain http address, so it is part of where the secrets go.
  await refused({id: 'telegram', proxy: 'http://proxy.other.test:3128'}, {code: 'secret-required', field: 'token'});
  await refused({id: 'ntfy', proxy: 'http://proxy.other.test:3128', secrets: {topic: 'secret-topic-name'}}, {
    code: 'secret-required',
    field: 'token',
  });
  await refused({id: 'webhook', proxy: 'http://proxy.other.test:3128'}, {code: 'secret-required', field: 'url'});

  const state = await readState();

  assert.equal(state.channels.telegram.api, TELEGRAM.api);
  assert.equal(state.channels.telegram.proxy, '');
  assert.equal(state.channels.ntfy.server, NTFY.server);

  await saveChannel('telegram', {api: 'https://bot-api.other.test', secrets: {token: '123456:SECRET_telegram_token'}});
  assert.equal((await readState()).channels.telegram.api, 'https://bot-api.other.test');
  await saveChannel('telegram', {api: TELEGRAM.api, secrets: {token: '123456:SECRET_telegram_token'}});
});

test('the test button sends one message through each channel, with the secrets in the request and nowhere else', async () => {
  for (const id of ['telegram', 'ntfy', 'webhook']) {
    const answer = await call('POST', '/channel/test', {id});

    assert.deepEqual(answer, {status: 200, body: {ok: true}});
  }

  const [telegram, ntfy, webhook] = stub.all();

  assert.equal(telegram.url, 'https://telegram.test/bot123456:SECRET_telegram_token/sendMessage');
  assert.equal(telegram.type, 'application/json');
  assert.deepEqual(telegram.body, {
    chat_id: '4242',
    disable_web_page_preview: true,
    link_preview_options: {is_disabled: true},
    text: 'Test message from the device test-device. If you can read this, the channel works.',
  });
  assert.equal(telegram.rc, '');

  assert.equal(ntfy.url, 'https://ntfy.test/');
  assert.deepEqual(ntfy.body, {
    message: telegram.body.text,
    priority: 4,
    title: 'test-device',
    topic: 'secret-topic-name',
  });
  assert.equal(ntfy.rc, 'header = Authorization: Bearer tk_secret_access_token');

  assert.equal(webhook.url, 'https://hook.test/secret/path');
  assert.deepEqual(Object.keys(webhook.body).sort(), ['device', 'plugin', 'text', 'topic', 'ts']);
  assert.equal(webhook.body.topic, 'device');
  assert.equal(webhook.body.device, 'test-device');
  assert.equal(webhook.body.plugin, 'notifier');
  assert.match(webhook.body.ts, /^1970-01-01T00:00:\d\dZ$/);
  assert.equal(webhook.rc, 'header = X-Key: secret-header-value');

  for (const sent of [telegram, ntfy, webhook]) {
    assert.equal(sent.argv, '', 'notify.sh got arguments');
  }

  const log = logOf();

  for (const secret of [...SECRETS, 'Test message', 'secret-header-value']) {
    assert.ok(!log.includes(secret), `the log shows ${secret}`);
  }
});

test('the proxy goes to wget as settings, never as an argument', async () => {
  await saveChannel('webhook', {proxy: 'http://proxy.test:3128', secrets: WEBHOOK.secrets});
  assert.equal((await call('POST', '/channel/test', {id: 'webhook'})).status, 200);

  const sent = stub.all().at(-1);

  assert.equal(
    sent.rc,
    'use_proxy = on\nhttp_proxy = http://proxy.test:3128\nhttps_proxy = http://proxy.test:3128\nheader = X-Key: secret-header-value',
  );
  assert.equal(sent.argv, '');
  await saveChannel('webhook', {proxy: '', secrets: WEBHOOK.secrets});
});

test('a test that fails says why in a code the page can word, and keeps the answer text out of the log', async () => {
  stub.reply('default', {exit: 8, http: '401', body: '{"ok":false,"description":"Unauthorized SECRET_BODY_TEXT"}'});

  const answer = await call('POST', '/channel/test', {id: 'telegram'});

  assert.deepEqual(answer, {status: 200, body: {ok: false, code: 'bad-token', http: 401}});
  golden('test-failed', answer.body);

  const channel = (await readState()).channels.telegram;

  assert.equal(channel.lastError.code, 'bad-token');
  assert.equal(channel.stopped, 'bad-token');
  assert.match(logOf(), /telegram: not sent: bad-token \(http 401\)/);
  assert.ok(!logOf().includes('SECRET_BODY_TEXT'));
  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});
});

test('a channel that is not set up has no test', async () => {
  await saveChannel('ntfy', {enabled: false, removeSecrets: ['topic']});

  assert.equal((await call('POST', '/channel/test', {id: 'ntfy'})).status, 409);
});

test('the chat search lists each chat once, newest first, with the stored token', async () => {
  const updates = {
    ok: true,
    result: [
      {update_id: 1, message: {chat: {id: 111, type: 'private', first_name: 'Ann', last_name: 'Lee'}}},
      {update_id: 2, message: {chat: {id: -100222, type: 'supergroup', title: 'Home'}}},
      {update_id: 3, message: {chat: {id: 111, type: 'private', first_name: 'Ann', last_name: 'Lee'}}},
      {update_id: 4, channel_post: {chat: {id: -100333, type: 'channel', title: 'Alerts', username: 'alerts_ch'}}},
    ],
  };

  stub.reply('default', {exit: 0, http: '200', body: JSON.stringify(updates)});

  const before = stub.count();
  const answer = await call('POST', '/telegram/chats', {});

  golden('chats', answer.body);
  assert.deepEqual(answer.body, {
    ok: true,
    chats: [
      {id: '-100333', title: 'Alerts', type: 'channel'},
      {id: '111', title: 'Ann Lee', type: 'private'},
      {id: '-100222', title: 'Home', type: 'supergroup'},
    ],
  });

  const sent = stub.sent(before + 1);

  assert.equal(sent.url, 'https://telegram.test/bot123456:SECRET_telegram_token/getUpdates');
  // Telegram keeps `allowed_updates` as a setting of the bot, so looking up chats must not name it.
  assert.deepEqual(sent.body, {limit: 30, timeout: 0});
});

test('the chat search takes a token that is typed but not saved, and a stored one only goes to the stored address', async () => {
  const before = stub.count();

  await call('POST', '/telegram/chats', {token: '999:typed_token', api: 'https://telegram.test'});
  assert.equal(stub.sent(before + 1).url, 'https://telegram.test/bot999:typed_token/getUpdates');

  const answer = await call('POST', '/telegram/chats', {api: 'https://elsewhere.test'});

  assert.equal(answer.status, 422);
  assert.deepEqual(answer.body, {error: 'invalid', code: 'secret-required', field: 'token'});

  const proxied = await call('POST', '/telegram/chats', {proxy: 'http://proxy.other.test:3128'});

  assert.deepEqual(proxied.body, {error: 'invalid', code: 'secret-required', field: 'token'});
  assert.equal(stub.count(), before + 1);
});

test('a chat search that fails says why', async () => {
  stub.reply('default', {exit: 8, http: '409',
    body: '{"ok":false,"description":"Conflict: can\'t use getUpdates while webhook is active"}'});

  assert.deepEqual((await call('POST', '/telegram/chats', {})).body, {ok: false, code: 'webhook-active', http: 409});
});

test('a chat search that meets another program reading the bot says so, and not that there is a webhook', async () => {
  stub.reply('default', {exit: 8, http: '409',
    body: '{"ok":false,"description":"Conflict: terminated by other getUpdates request"}'});

  assert.deepEqual((await call('POST', '/telegram/chats', {})).body, {ok: false, code: 'bot-busy', http: 409});
});

test('the general settings take a language, and nothing else', async () => {
  const answer = await call('POST', '/settings', {language: 'ru'});

  assert.equal(answer.status, 200);
  assert.equal(answer.body.language, 'ru');
  assert.equal((await call('POST', '/settings', {language: 'de'})).status, 422);
  await call('POST', '/settings', {language: 'en'});
});

const KINDS = [
  'restart',
  'connection',
  'extenders',
  'storage',
  'plugin-failed',
  'mndw-updated',
  'notices',
  'clients',
];

test('a new device is told nothing: every kind is off, also the restart and the messages of plugins', async () => {
  const state = await readState();

  assert.deepEqual(Object.keys(state.kinds).sort(), [...KINDS].sort());

  for (const id of KINDS) {
    assert.equal(state.kinds[id].on, false, id);
  }

  assert.equal(state.kinds.notices.level, 'warning');
  assert.equal(state.kinds.clients.random, false);
  assert.deepEqual(state.noticePlugins, []);
});

test('a switch of a kind changes that kind only, and a wrong request changes nothing', async () => {
  const on = await call('POST', '/settings', {kinds: {extenders: {on: true}, notices: {level: 'error'}}});

  assert.equal(on.status, 200);
  assert.equal(on.body.kinds.extenders.on, true);
  assert.equal(on.body.kinds.notices.level, 'error');
  assert.equal(on.body.kinds.storage.on, false);

  await call('POST', '/settings', {kinds: {clients: {on: true, random: true}}});
  assert.deepEqual((await readState()).kinds.clients, {on: true, random: true});

  for (
    const wrong of [
      {restart: {on: true}, nonsense: {on: true}},
      {internet: {on: true}},
      {storage: {on: 'yes'}},
      {notices: {level: 'loud'}},
      {storage: {level: 'all'}},
      {restart: {random: true}},
      {notices: {plugins: {'not-seen-yet': false}}},
      'everything',
    ]
  ) {
    const refusal = await call('POST', '/settings', {kinds: wrong});

    assert.equal(refusal.status, 422, JSON.stringify(wrong));
    assert.deepEqual(refusal.body, {error: 'invalid', code: 'invalid-kinds', field: 'kinds'});
  }

  const state = await readState();

  assert.equal(state.kinds.storage.on, false, 'a request with one wrong part must change nothing');
  assert.equal(state.kinds.restart.on, false);
  await call('POST', '/settings', {
    kinds: {extenders: {on: false}, notices: {level: 'warning'}, clients: {on: false, random: false}},
  });
});

const secretsOf = async (id) => (await readState()).channels[id].secrets;

test('Remove takes away the secrets it names, and no other', async () => {
  await saveChannel('ntfy', NTFY);
  await saveChannel('ntfy', {removeSecrets: ['token']});

  assert.deepEqual(await secretsOf('ntfy'), {topic: true, token: false});
  assert.equal((await readState()).channels.ntfy.configured, true, 'the access token is optional');
  assert.equal((await secretsOf('telegram')).token, true);
  await saveChannel('ntfy', {secrets: {token: NTFY.secrets.token}});
});

test('a list to remove that is not a list of this channel\'s secrets, or that also sets one of them, is refused', async () => {
  for (const removeSecrets of [['nonsense'], ['token'], 'token', [7]]) {
    const body = {id: 'ntfy', removeSecrets, secrets: removeSecrets[0] === 'token' ? {token: 'tk_other_token'} : {}};
    const answer = await call('POST', '/channel/save', body);

    assert.deepEqual([answer.status, answer.body], [400, {error: 'bad-request'}], JSON.stringify(removeSecrets));
  }

  assert.deepEqual(await secretsOf('ntfy'), {topic: true, token: true});
});

test('a channel that is on cannot lose a secret it needs; one that is off can, and then has no test and no chat search', async () => {
  await refused({id: 'telegram', removeSecrets: ['token']}, {code: 'required', field: 'token'});
  assert.equal((await secretsOf('telegram')).token, true);

  await saveChannel('telegram', {enabled: false, removeSecrets: ['token']});

  assert.equal((await secretsOf('telegram')).token, false);
  assert.equal((await readState()).channels.telegram.configured, false);

  const before = stub.count();

  assert.equal((await call('POST', '/channel/test', {id: 'telegram'})).status, 409);
  assert.deepEqual(
    (await call('POST', '/telegram/chats', {})).body,
    {error: 'invalid', code: 'required', field: 'token'},
  );
  assert.equal(stub.count(), before, 'a send went out with no token');
  await saveChannel('telegram', TELEGRAM);
});

test('a new address together with Remove asks for nothing to be typed again, and a secret that is kept still is', async () => {
  await saveChannel('ntfy', {enabled: false});
  await refused({id: 'ntfy', server: 'https://ntfy.other.test', removeSecrets: ['token']}, {
    code: 'secret-required',
    field: 'topic',
  });

  await saveChannel('ntfy', {server: 'https://ntfy.other.test', removeSecrets: ['topic', 'token']});

  const state = await readState();

  assert.deepEqual(state.channels.ntfy.secrets, {topic: false, token: false});
  assert.equal(state.channels.ntfy.server, 'https://ntfy.other.test');
  await saveChannel('ntfy', {...NTFY, enabled: true});
});

test('a save that holds only the switch changes the switch and nothing else', async () => {
  await saveChannel('webhook', WEBHOOK);

  const before = await readState();

  await saveChannel('webhook', {enabled: false});

  const off = (await readState()).channels.webhook;

  assert.equal(off.enabled, false);
  assert.deepEqual({...off, enabled: true}, before.channels.webhook);
  await saveChannel('webhook', {enabled: true});
  assert.deepEqual((await readState()).channels.webhook, before.channels.webhook);
});

test('a save with no switch in it leaves the channel where it is, on or off', async () => {
  await saveChannel('webhook', {enabled: false});
  await saveChannel('webhook', {label: 'other'});
  assert.equal((await readState()).channels.webhook.enabled, false);

  await saveChannel('webhook', {enabled: true});
  await saveChannel('webhook', {label: 'device'});
  assert.equal((await readState()).channels.webhook.enabled, true);
});

test('a channel is not turned on without what it sends with, however it is asked', async () => {
  await saveChannel('webhook', {enabled: false, removeSecrets: ['url']});
  await refused({id: 'webhook', enabled: true}, {code: 'required', field: 'url'});

  assert.equal((await readState()).channels.webhook.enabled, false);
  await saveChannel('webhook', {...WEBHOOK, enabled: true});
});

test('the first save of a channel that was not set up, with no switch in it, leaves it off, and it can send a test message', async () => {
  await saveChannel('webhook', {enabled: false, removeSecrets: ['url']});
  assert.equal((await readState()).channels.webhook.configured, false);

  const {enabled: _on, ...settings} = WEBHOOK;
  const saved = await saveChannel('webhook', settings);

  assert.equal(saved.configured, true);
  assert.equal(saved.enabled, false);
  assert.equal((await readState()).channels.webhook.enabled, false);

  stub.reply('default', {exit: 0, http: '200', body: '{"ok":true}'});

  const before = stub.count();

  assert.deepEqual(await call('POST', '/channel/test', {id: 'webhook'}), {status: 200, body: {ok: true}});
  assert.equal(stub.count(), before + 1);
  await saveChannel('webhook', {enabled: true});
});
