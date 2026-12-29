import {readFileSync} from 'node:fs';
import {settled} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {testBackendErrors} from '@mndw/sdk/testing';
import {type Backend, type Mounted, backendWith, choose, mountPage, type} from './test-support/mount';
import {golden, json} from './test-support/wire';

let mounted: Mounted | null = null;
let current: Backend | null = null;

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.useRealTimers();
});

function open(change?: (backend: Backend) => void): Mounted {
  current = backendWith(change);
  mounted = mountPage(current);

  return mounted;
}

/** Waits for the page to read the state of the device. */
async function ready(page: Mounted): Promise<void> {
  await vi.waitFor(() => expect(page.has('channel-telegram')).toBe(true));
}

const text = (page: Mounted, testId: string): string => (page.q(testId).textContent ?? '').replace(/\s+/g, ' ').trim();

const off = (page: Mounted, testId: string): boolean => (page.q(testId) as HTMLElement & {disabled: boolean}).disabled;

/** What the field below the input says is wrong with it. */
const problemOf = (page: Mounted, testId: string): string => {
  const field = page.q(testId).closest('mndw-field') as (HTMLElement & {error?: string}) | null;

  return field?.error ?? field?.getAttribute('error') ?? '';
};

const hintOf = (page: Mounted, testId: string): string => {
  const field = page.q(testId).closest('mndw-field') as (HTMLElement & {hint?: string}) | null;

  return field?.hint ?? field?.getAttribute('hint') ?? '';
};

const markShown = (page: Mounted): boolean => page.q('general-saved-mark').dataset.shown === 'true';

/** Presses a channel's switch the way a person does. */
const flip = async (page: Mounted, id: string, on: boolean): Promise<void> => {
  (page.q(`${id}-enabled`) as HTMLElement & {checked: boolean}).checked = on;
  page.q(`${id}-enabled`).dispatchEvent(new Event('change', {bubbles: true}));
  await settled();
};

const checked = (page: Mounted, id: string): boolean =>
  (page.q(`${id}-enabled`) as HTMLElement & {checked: boolean}).checked;

/**
 * Watches a card the way an eye would: every change of an attribute and of a text in it is written down with the
 * element it happened in, and the text of the whole card is read after every batch of changes.
 */
const watch = (page: Mounted, testId: string) => {
  const card = page.q(testId);
  const changes: string[] = [];
  const texts: string[] = [];
  const where = (node: Node): string => {
    const element = node instanceof Element ? node : node.parentElement;

    return element?.closest('[data-testid]')?.getAttribute('data-testid') ?? 'card';
  };
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      changes.push(`${where(record.target)}:${record.type === 'attributes' ? record.attributeName : 'text'}`);
    }

    texts.push((card.textContent ?? '').replace(/\s+/g, ' '));
  });

  observer.observe(card, {attributes: true, childList: true, characterData: true, subtree: true});

  return {
    changes,
    texts,
    stop: () => {
      observer.disconnect();

      return changes;
    },
  };
};

/** What a person would see change: the buttons going gray, the fields being locked, a busy text. */
// (`readonly` is not among them: it looks like nothing.)
const LOOKS = ['disabled', 'aria-busy'];
const looks = (changes: string[], except: string[] = []): string[] => {
  return changes.filter((change) => LOOKS.some((name) => change.endsWith(`:${name}`)) && !except.includes(change));
};

const fakeTimers = (): void => {
  vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});
};

/** Opens a channel that is not set up, the way the person does: with its Set up button. */
const openSetup = async (page: Mounted, id: string): Promise<void> => {
  await click(page, `${id}-setup`);
};

const hidden = (page: Mounted, testId: string): boolean => (page.q(testId) as HTMLElement).hidden;

const click = async (page: Mounted, testId: string): Promise<void> => {
  page.q(testId).click();
  await settled();
};

/** The state of the device with some of its channels set up, as the backend recorded it. */
const configured = (change?: (state: Record<string, any>) => void) => (backend: Backend) => {
  backend.state = golden('state-configured');
  change?.(backend.state);
};

describe('a device with nothing set up', () => {
  it('shows each channel as not set up, and offers nothing to save or send yet', async () => {
    const page = open();

    await ready(page);

    for (const id of ['telegram', 'ntfy', 'webhook']) {
      expect(page.q(`${id}-status`).dataset.status).toBe('setup');
      expect(off(page, `${id}-save`)).toBe(true);
      expect(off(page, `${id}-test`)).toBe(true);
    }

    expect(text(page, 'telegram-status')).toBe('Not set up');
    expect(text(page, 'telegram-last-ok')).toBe('Never');
    expect(text(page, 'telegram-last-error')).toBe('None');
    expect((page.q('telegram-api') as HTMLInputElement).value).toBe('https://api.telegram.org');
    expect((page.q('ntfy-server') as HTMLInputElement).value).toBe('https://ntfy.sh');
    expect(page.has('telegram-waiting')).toBe(false);
  });

  it('asks for every secret as a password field, and for the chat', async () => {
    const page = open();

    await ready(page);

    expect(page.q('telegram-token').getAttribute('type')).toBe('password');
    expect(page.q('ntfy-topic').getAttribute('type')).toBe('password');
    expect(page.q('webhook-url').getAttribute('type')).toBe('password');
    expect(page.q('telegram-chat').getAttribute('type')).not.toBe('password');
  });

  it('turns a channel on with what was typed, sends the secret once, and shows only that it is set', async () => {
    const page = open();

    await ready(page);
    await type(page.q('telegram-token'), '123456:SECRET_telegram_token');
    await type(page.q('telegram-chat'), '4242');

    expect(page.has('telegram-enabled')).toBe(false);
    expect(off(page, 'telegram-save')).toBe(false);
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.has('telegram-saved')).toBe(true));

    expect(page.posted('channel-save')).toEqual([{
      id: 'telegram',
      enabled: true,
      api: 'https://api.telegram.org',
      chat: '4242',
      proxy: '',
      secrets: {token: '123456:SECRET_telegram_token'},
      removeSecrets: [],
    }]);
    expect(page.has('telegram-token-set')).toBe(true);
    expect(page.has('telegram-token')).toBe(false);
    expect(page.host.innerHTML).not.toContain('SECRET_telegram_token');
    expect(page.q('telegram-status').dataset.status).toBe('on');
    expect(page.has('telegram-enabled')).toBe(true);
    expect(checked(page, 'telegram')).toBe(true);
  });

  it('has no switch, and saves only a channel that has what it sends with', async () => {
    const page = open();

    await ready(page);
    await choose(page.q('ntfy-priority'), '5');

    expect(page.has('ntfy-enabled')).toBe(false);
    expect(off(page, 'ntfy-save')).toBe(true);
    expect(text(page, 'ntfy-fields')).toContain('Fill in the required fields to set the channel up.');
    expect(problemOf(page, 'ntfy-topic')).toBe('');

    await type(page.q('ntfy-topic'), 'a-long-topic-name');
    expect(off(page, 'ntfy-save')).toBe(false);
  });

  it('sends the priority as a number, and the proxy and address as typed, trimmed', async () => {
    const page = open();

    await ready(page);
    await type(page.q('ntfy-topic'), 'a-long-topic-name');
    await type(page.q('ntfy-server'), ' https://ntfy.example.test ');
    await type(page.q('ntfy-proxy'), 'http://192.168.1.2:3128');
    await choose(page.q('ntfy-priority'), '5');
    await click(page, 'ntfy-save');

    expect(page.posted('channel-save')[0]).toEqual({
      id: 'ntfy',
      enabled: true,
      server: 'https://ntfy.example.test',
      priority: 5,
      proxy: 'http://192.168.1.2:3128',
      // The access token was never set, so nothing is sent for it and nothing is removed.
      secrets: {topic: 'a-long-topic-name'},
      removeSecrets: [],
    });
  });
});

describe('a channel that is set up', () => {
  it('shows a secret as set, with a way to change it, and never the secret', async () => {
    const page = open(configured());

    await ready(page);

    expect(page.has('telegram-token-set')).toBe(true);
    expect(page.has('telegram-token')).toBe(false);
    expect(page.has('ntfy-topic-set')).toBe(true);
    expect(page.has('webhook-url-set')).toBe(true);
    expect(text(page, 'telegram-token-set')).toContain('Set');
    expect(off(page, 'telegram-save')).toBe(true);
    expect(off(page, 'telegram-test')).toBe(false);
  });

  it('changes one secret on its own, leaving the others as they are', async () => {
    const page = open(configured());

    await ready(page);
    await click(page, 'ntfy-token-change');
    await type(page.q('ntfy-token'), 'tk_new_token');
    await click(page, 'ntfy-save');

    expect(page.posted('channel-save')[0].secrets).toEqual({token: 'tk_new_token'});
  });

  it('asks for the secrets again when the address they go to changes, and will not save without them', async () => {
    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-api'), 'https://bot-api.example.test');

    expect(page.has('telegram-token')).toBe(true);
    expect(problemOf(page, 'telegram-token')).toBe('');
    expect(hintOf(page, 'telegram-token')).toContain('The address or the proxy changed');
    expect(off(page, 'telegram-save')).toBe(true);

    await type(page.q('telegram-token'), '123456:another_token');
    expect(off(page, 'telegram-save')).toBe(false);
    await click(page, 'telegram-save');

    expect(page.posted('channel-save')[0]).toMatchObject({
      api: 'https://bot-api.example.test',
      secrets: {token: '123456:another_token'},
    });
  });

  it('gives the secret back when the address is put back', async () => {
    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-api'), 'https://bot-api.example.test');
    await type(page.q('telegram-api'), 'https://telegram.test');

    expect(page.has('telegram-token-set')).toBe(true);
    expect(off(page, 'telegram-save')).toBe(true);
  });

  it('asks for the header again when a webhook gets a new address, and will not save until it is typed or removed', async () => {
    const page = open(configured());

    await ready(page);
    await click(page, 'webhook-url-change');
    await type(page.q('webhook-url'), 'https://hook.example.test/new');

    expect(page.has('webhook-header')).toBe(true);
    expect(off(page, 'webhook-save')).toBe(true);

    await type(page.q('webhook-header'), 'X-Key: new');
    expect(off(page, 'webhook-save')).toBe(false);
    await click(page, 'webhook-save');

    expect(page.posted('channel-save')[0].secrets).toEqual({url: 'https://hook.example.test/new',
      header: 'X-Key: new'});
    expect(page.posted('channel-save')[0].removeSecrets).toEqual([]);
  });

  it('puts what the device refused next to the field, in words', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.save = json({error: 'invalid', code: 'invalid-chat', field: 'chat'}, 422);
    });

    await ready(page);
    await type(page.q('telegram-chat'), 'not a chat');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(problemOf(page, 'telegram-chat')).not.toBe(''));

    expect(problemOf(page, 'telegram-chat')).toBe('Use a number such as -1001234567890, or a name such as @mychannel.');
    expect(off(page, 'telegram-save')).toBe(false);
  });

  it('says so when the device does not answer a save', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.save = json({}, 503);
    });

    await ready(page);
    await type(page.q('telegram-chat'), '1');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.has('telegram-form-problem')).toBe(true));

    expect(text(page, 'telegram-form-problem')).toBe('The notification service did not answer.');
  });

  it('takes the changes back with Cancel', async () => {
    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-chat'), '999');
    await click(page, 'telegram-cancel');

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('4242');
    expect(off(page, 'telegram-save')).toBe(true);
  });
});

describe('the test message', () => {
  it('is sent for the saved settings, and says that it went', async () => {
    const page = open(configured());

    await ready(page);
    await click(page, 'telegram-test');
    await vi.waitFor(() => expect(page.has('telegram-test-result')).toBe(true));

    expect(page.posted('channel-test')).toEqual([{id: 'telegram'}]);
    expect(text(page, 'telegram-test-result')).toBe('The test message was sent.');
  });

  it('says why it did not go, in plain words', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.test = json(golden('test-failed'));
    });

    await ready(page);
    await click(page, 'telegram-test');
    await vi.waitFor(() => expect(page.has('telegram-test-result')).toBe(true));

    expect(text(page, 'telegram-test-result')).toBe('Telegram does not accept this bot token.');
  });

  it('waits for a save first, and says so', async () => {
    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-chat'), '1');

    expect(off(page, 'telegram-test')).toBe(true);
    expect(page.host.textContent).toContain('Save the changes before you send a test message.');
  });

  it('shows that it is being sent, and one test at a time', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    let release: () => void = () => undefined;
    const page = open((backend) => {
      configured()(backend);
      backend.testGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await click(page, 'telegram-test');

    // Nothing shows that the device is asked until it has taken 400 ms.
    await vi.advanceTimersByTimeAsync(399);
    expect(page.has('telegram-testing')).toBe(false);
    expect(off(page, 'telegram-test')).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(page.has('telegram-testing')).toBe(true);
    expect(off(page, 'telegram-test')).toBe(true);
    await click(page, 'telegram-test');
    expect(page.count('channel-test')).toBe(1);
    release();
    await vi.waitFor(() => expect(page.has('telegram-test-result')).toBe(true));
  });

  it('is not offered when the device has no wget that can use HTTPS', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.state.wget = 'none';
    });

    await ready(page);

    expect(page.has('no-wget')).toBe(true);
    expect(page.q('no-wget').textContent).toContain('opkg install wget-ssl ca-bundle');
    expect(off(page, 'telegram-test')).toBe(true);
  });
});

describe('finding the Telegram chat', () => {
  const CHATS = {
    ok: true,
    chats: [
      {id: '-100333', title: 'Alerts', type: 'channel'},
      {id: '111', title: 'Ann Lee', type: 'private'},
    ],
  };

  it('needs a token, typed or saved', async () => {
    const page = open();

    await ready(page);

    expect(off(page, 'telegram-find-chat')).toBe(true);

    await type(page.q('telegram-token'), '123456:typed');
    expect(off(page, 'telegram-find-chat')).toBe(false);
  });

  it('lists the chats that wrote to the bot and puts the chosen one in the chat field', async () => {
    const page = open((backend) => {
      backend.chats = json(CHATS);
    });

    await ready(page);
    await type(page.q('telegram-token'), '123456:typed');
    await click(page, 'telegram-find-chat');
    await vi.waitFor(() => expect(page.has('telegram-chats')).toBe(true));

    expect(page.posted('telegram-chats')).toEqual([{token: '123456:typed', api: 'https://api.telegram.org',
      proxy: ''}]);
    expect(text(page, 'telegram-chats')).toContain('Alerts');
    expect(text(page, 'telegram-chats')).toContain('Channel, -100333');
    expect(text(page, 'telegram-chats')).toContain('Private chat, 111');

    await click(page, 'telegram-use-111');

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('111');
    expect(page.has('telegram-chats')).toBe(false);
  });

  it('uses the saved token when none is typed, and sends none', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.chats = json(CHATS);
    });

    await ready(page);
    await click(page, 'telegram-find-chat');
    await vi.waitFor(() => expect(page.has('telegram-chats')).toBe(true));

    expect(page.posted('telegram-chats')[0]).toEqual({api: 'https://telegram.test', proxy: ''});
  });

  it('says what to do when no chat wrote to the bot', async () => {
    const page = open();

    await ready(page);
    await type(page.q('telegram-token'), '123456:typed');
    await click(page, 'telegram-find-chat');
    await vi.waitFor(() => expect(page.has('telegram-chats-empty')).toBe(true));

    expect(text(page, 'telegram-chats-empty')).toContain('Write any message to your bot in Telegram');
  });

  it('says why the search failed', async () => {
    const page = open((backend) => {
      backend.chats = json({ok: false, code: 'bad-token', http: 401});
    });

    await ready(page);
    await type(page.q('telegram-token'), '123456:typed');
    await click(page, 'telegram-find-chat');
    await vi.waitFor(() => expect(page.has('telegram-chats-problem')).toBe(true));

    expect(text(page, 'telegram-chats-problem')).toBe('Telegram does not accept this bot token.');
  });
});

describe('the state of a channel', () => {
  it('shows the waiting messages, how long the oldest has waited and when the next try is', async () => {
    const page = open((backend) => {
      backend.state = golden('state-waiting');
    });

    await ready(page);

    expect(page.q('telegram-status').dataset.status).toBe('waiting');
    expect(text(page, 'telegram-waiting')).toContain('1 message is waiting');
    expect(text(page, 'telegram-waiting')).toContain('The oldest has waited 1m.');
    expect(text(page, 'telegram-waiting')).toContain('Next try in 30s.');
    expect(text(page, 'telegram-last-error')).toContain('The device could not reach the server.');
  });

  it('shows a stopped channel with the reason and no next try, and offers to discard what waits', async () => {
    const page = open((backend) => {
      backend.state = golden('state-stopped');
    });

    await ready(page);

    expect(page.q('telegram-status').dataset.status).toBe('stopped');
    expect(text(page, 'telegram-waiting')).toContain('Sending is stopped until the settings are corrected and saved.');
    expect(text(page, 'telegram-waiting')).not.toContain('Next try');
    expect(text(page, 'telegram-last-error')).toContain('Telegram does not accept this bot token.');
  });

  it('discards the waiting messages when asked', async () => {
    const page = open((backend) => {
      backend.state = golden('state-waiting');
    });

    await ready(page);
    await click(page, 'telegram-discard');
    await vi.waitFor(() => expect(page.has('telegram-waiting')).toBe(false));

    expect(page.posted('channel-clear')).toEqual([{id: 'telegram'}]);
  });

  it('names the last success once there was one', async () => {
    const page = open((backend) => {
      backend.state = golden('state-configured');
      backend.state.channels.telegram.lastOk = 1_700_000_000;
    });

    await ready(page);

    expect(text(page, 'telegram-last-ok')).toMatch(/2023/);
  });

  it('tells a person whose address redirects what to check, and does not show where it redirects to', async () => {
    const page = open((backend) => {
      backend.state = golden('state-stopped');
      backend.state.channels.telegram.stopped = 'redirected';
      backend.state.channels.telegram.lastError = {code: 'redirected', at: 1_766_000_000, http: 301};
    });

    await ready(page);

    expect(text(page, 'telegram-last-error')).toContain(
      'The server redirects the request to another address (HTTP 301). Check the address: it may need https:// instead of http://, or a slash at the end.',
    );
  });

  it('follows the device while the page is open, and leaves what is being typed alone', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-chat'), '777');
    expect(page.has('telegram-waiting')).toBe(false);

    current!.state = golden('state-waiting');
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(page.has('telegram-waiting')).toBe(true));

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('777');
  });

  it('says when the service does not answer, and recovers by itself', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const state = backendWith((backend) => {
      backend.down = testBackendErrors.unavailable('state');
    });

    current = state;
    mounted = mountPage(state);
    await vi.waitFor(() => expect(mounted?.has('backend-down')).toBe(true));

    state.down = null;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(mounted?.has('channel-telegram')).toBe(true));

    expect(mounted.has('backend-down')).toBe(false);
  });
});

describe('the general settings', () => {
  it('save the language of the messages and the restart switch at once', async () => {
    const page = open();

    await ready(page);
    await choose(page.q('general-language'), 'ru');
    await vi.waitFor(() => expect(text(page, 'general-saved')).toBe('Saved'));

    expect(page.posted('settings')).toEqual([{language: 'ru', restartNotice: true}]);

    (page.q('general-restart') as HTMLElement & {checked: boolean}).checked = false;
    page.q('general-restart').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();
    await vi.waitFor(() => expect(page.count('settings')).toBe(2));

    expect(page.posted('settings')[1]).toEqual({language: 'ru', restartNotice: false});
  });

  it('say so when the device did not take them', async () => {
    const page = open((backend) => {
      backend.general = json({error: 'invalid'}, 422);
    });

    await ready(page);
    await choose(page.q('general-language'), 'ru');
    await vi.waitFor(() => expect(page.has('general-failed')).toBe(true));
  });
});

describe('the diagnostics', () => {
  it('show the counters, the wget in use and the memory, and nothing of the messages', async () => {
    const page = open((backend) => {
      backend.diagnostics = golden('diagnostics');
      backend.diagnostics.counters.sent = 12;
      backend.diagnostics.counters.rssKb = 20480;
    });

    await ready(page);
    await vi.waitFor(() => expect(page.has('diagnostics-list')).toBe(true));

    expect(text(page, 'diag-wget')).toBe('wget-ssl');
    expect(text(page, 'diag-sent')).toBe('12');
    expect(text(page, 'diag-memory')).toMatch(/21/);
    expect(text(page, 'diagnostics-card')).toContain('up to 50 waiting messages for 24 hours');
  });

  it('say when they could not be read', async () => {
    const page = open((backend) => {
      backend.diagnostics = {} as never;
    });

    await ready(page);
    await vi.waitFor(() => expect(page.has('diagnostics-failed')).toBe(true));
  });
});

describe('a channel that is not set up', () => {
  it('is one line: its name, what it is, "Not set up" and a button, with the fields out of sight', async () => {
    const page = open();

    await ready(page);

    for (const id of ['telegram', 'ntfy', 'webhook']) {
      expect(hidden(page, `${id}-fields`), id).toBe(true);
      expect(page.q(`${id}-status`).textContent).toBe('Not set up');
      expect(page.q(`${id}-setup`).textContent).toBe('Set up');
      expect(page.q(`${id}-setup`).getAttribute('aria-expanded')).toBe('false');
    }

    expect(text(page, 'channel-telegram')).toContain('Messages come from a bot of your own.');
  });

  it('opens with its button, which says so to a screen reader, and puts the cursor in the first field', async () => {
    const page = open();

    await ready(page);
    await openSetup(page, 'telegram');

    expect(hidden(page, 'telegram-fields')).toBe(false);
    expect(page.q('telegram-setup').getAttribute('aria-expanded')).toBe('true');
    expect(page.q('telegram-setup').getAttribute('aria-controls')).toBe('telegram-fields');
    expect(document.activeElement).toBe(page.q('telegram-token'));
    expect(hidden(page, 'ntfy-fields')).toBe(true);
  });

  it('keeps what was typed when it is closed with the button and opened again', async () => {
    const page = open();

    await ready(page);
    await openSetup(page, 'telegram');
    await type(page.q('telegram-chat'), '-100777');
    await openSetup(page, 'telegram');

    expect(hidden(page, 'telegram-fields')).toBe(true);

    await openSetup(page, 'telegram');

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('-100777');
  });

  it('is not closed, and loses nothing, when the device is read again', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    await openSetup(page, 'telegram');
    await type(page.q('telegram-chat'), '-100777');
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);

    expect(hidden(page, 'telegram-fields')).toBe(false);
    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('-100777');
  });

  it('stays open after a save, also after one that was refused', async () => {
    const page = open((backend) => {
      backend.save = json({error: 'invalid', code: 'invalid-chat', field: 'chat'}, 422);
    });

    await ready(page);
    await openSetup(page, 'telegram');
    await type(page.q('telegram-token'), '123456:token');
    await type(page.q('telegram-chat'), 'not a chat');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(problemOf(page, 'telegram-chat')).not.toBe(''));

    expect(hidden(page, 'telegram-fields')).toBe(false);

    current!.save = null;
    await type(page.q('telegram-chat'), '-100777');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.has('telegram-saved')).toBe(true));

    expect(hidden(page, 'telegram-fields')).toBe(false);
  });

  it('stays open after a Save that leaves it not set up, and then has no switch and asks for everything again', async () => {
    const page = open(configured((state) => {
      state.channels.telegram.enabled = false;
    }));

    await ready(page);
    await click(page, 'telegram-token-remove');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.has('telegram-saved')).toBe(true));

    expect(hidden(page, 'telegram-fields')).toBe(false);
    expect(page.q('telegram-status').dataset.status).toBe('setup');
    expect(page.has('telegram-enabled')).toBe(false);
    expect(page.posted('channel-save')[0].enabled).toBeUndefined();
    expect(off(page, 'telegram-save')).toBe(true);

    await type(page.q('telegram-token'), '123456:NEW_token');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.posted('channel-save')).toHaveLength(2));

    expect(page.posted('channel-save')[1].enabled).toBe(true);
  });

  it('gives the focus to its Set up button when Cancel closes it', async () => {
    const page = open();

    await ready(page);
    await openSetup(page, 'telegram');
    await type(page.q('telegram-chat'), '-100777');
    await click(page, 'telegram-cancel');
    await settled();

    expect(document.activeElement).toBe(page.q('telegram-setup'));
  });

  it('goes back to its line with Cancel, and what was typed goes', async () => {
    const page = open();

    await ready(page);
    await openSetup(page, 'telegram');
    await type(page.q('telegram-chat'), '-100777');
    await click(page, 'telegram-cancel');

    expect(hidden(page, 'telegram-fields')).toBe(true);
    expect(page.q('telegram-setup').getAttribute('aria-expanded')).toBe('false');
    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('');
  });

  it('is open, with no Set up button, once it is set up, also when it is off or stopped', async () => {
    const page = open((backend) => {
      backend.state = golden('state-stopped');
      backend.state.channels.ntfy = {...golden('state-configured').channels.ntfy, enabled: false};
    });

    await ready(page);

    expect(hidden(page, 'telegram-fields')).toBe(false);
    expect(page.has('telegram-setup')).toBe(false);
    expect(page.q('telegram-status').dataset.status).toBe('stopped');
    expect(hidden(page, 'ntfy-fields')).toBe(false);
    expect(page.q('ntfy-status').dataset.status).toBe('off');
  });
});

describe('the diagnostics card', () => {
  it('is closed until it is opened, and has its figures ready', async () => {
    const page = open();

    await ready(page);
    await vi.waitFor(() => expect(page.has('diagnostics-list')).toBe(true));

    expect((page.q('diagnostics-item') as HTMLElement & {open: boolean}).open).toBe(false);
    expect(page.q('diagnostics-card').localName).toBe('mndw-accordion');
  });
});

describe('what the page says when a call goes wrong', () => {
  it('words the test result with the tone of the notice: information when it went, an error when it did not', async () => {
    const page = open(configured());

    await ready(page);
    await click(page, 'telegram-test');
    await vi.waitFor(() => expect(page.has('telegram-test-result')).toBe(true));

    expect(page.q('telegram-test-result').getAttribute('tone')).toBe('info');

    current!.test = json({ok: false, code: 'no-network', http: null});
    await click(page, 'telegram-test');
    await vi.waitFor(() => expect(page.q('telegram-test-result').getAttribute('tone')).toBe('error'));
  });

  it('does not call a refused test or search a refused save', async () => {
    const page = open(configured());

    await ready(page);
    current!.test = json({error: 'bad-request'}, 400);
    await click(page, 'telegram-test');
    await vi.waitFor(() => expect(page.has('telegram-test-result')).toBe(true));

    expect(text(page, 'telegram-test-result')).toBe(
      'The notification service did not accept the request. Reload the page and try again.',
    );

    current!.test = json({error: 'not-configured'}, 409);
    await click(page, 'telegram-test');
    await vi.waitFor(() => expect(text(page, 'telegram-test-result')).toContain('not set up any more'));
  });

  it('says that the bot is busy with another program, and that the search failed on the device', async () => {
    const page = open(configured());

    await ready(page);
    current!.chats = json({ok: false, code: 'bot-busy', http: 409});
    await click(page, 'telegram-find-chat');
    await vi.waitFor(() => expect(page.has('telegram-chats-problem')).toBe(true));

    expect(text(page, 'telegram-chats-problem')).toBe(
      'Another program is reading this bot\'s messages right now. Try again in a minute.',
    );

    current!.chats = json({ok: false, code: 'internal', http: null});
    await click(page, 'telegram-find-chat');
    await vi.waitFor(() =>
      expect(text(page, 'telegram-chats-problem')).toBe('The device could not ask Telegram. Try again.')
    );
  });

  it('asks for the secrets again when only the proxy changes', async () => {
    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-proxy'), 'http://192.168.1.2:3128');

    expect(page.has('telegram-token')).toBe(true);
    expect(off(page, 'telegram-save')).toBe(true);
    expect(off(page, 'telegram-find-chat')).toBe(true);

    await type(page.q('telegram-token'), '123456:another_token');
    await click(page, 'telegram-save');

    expect(page.posted('channel-save')[0]).toMatchObject({
      proxy: 'http://192.168.1.2:3128',
      secrets: {token: '123456:another_token'},
    });
  });

  it('keeps the cards but greys them and takes away their buttons when the device has not answered twice', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open(configured());

    await ready(page);
    expect(page.q('cards').hasAttribute('inert')).toBe(false);

    current!.down = testBackendErrors.unavailable('state');
    await vi.advanceTimersByTimeAsync(5000);

    // One read that fails is not news: a field that is typed in keeps its focus.
    expect(page.has('backend-down')).toBe(false);
    expect(page.q('cards').hasAttribute('inert')).toBe(false);

    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(page.has('backend-down')).toBe(true));

    expect(page.q('cards').hasAttribute('inert')).toBe(true);
    expect(page.has('channel-telegram')).toBe(true);

    current!.down = null;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(page.has('backend-down')).toBe(false));

    expect(page.q('cards').hasAttribute('inert')).toBe(false);
  });
});

describe('removing a secret', () => {
  it('is offered beside Change at every secret that is set', async () => {
    const page = open(configured());

    await ready(page);

    for (const name of ['telegram-token', 'ntfy-topic', 'ntfy-token', 'webhook-url', 'webhook-header']) {
      expect(page.has(`${name}-change`), name).toBe(true);
      expect(page.has(`${name}-remove`), name).toBe(true);
      expect(page.q(`${name}-remove`).getAttribute('aria-label')).toMatch(/^Remove /);
    }
  });

  it('says that the value will go, with the advice to revoke a Telegram token, and takes the focus to that sentence', async () => {
    const page = open(configured());

    await ready(page);
    await click(page, 'telegram-token-remove');

    expect(text(page, 'telegram-token-removing')).toContain(
      'The token will be removed from the device. To make sure nobody else can use it, revoke it with @BotFather.',
    );
    expect(page.has('telegram-token-set')).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('telegram-token-removing')));

    await click(page, 'ntfy-token-remove');
    expect(text(page, 'ntfy-token-removing')).toContain('This value will be removed from the device.');
  });

  it('leaves the device with Save, as a name to remove and not as an empty value, and the focus goes to the confirmation', async () => {
    const page = open(configured((state) => {
      state.channels.ntfy.enabled = false;
    }));

    await ready(page);
    await click(page, 'ntfy-token-remove');
    expect(off(page, 'ntfy-save')).toBe(false);
    await click(page, 'ntfy-save');
    await vi.waitFor(() => expect(page.has('ntfy-saved')).toBe(true));

    expect(page.posted('channel-save')[0].secrets).toEqual({});
    expect(page.posted('channel-save')[0].removeSecrets).toEqual(['token']);
    // The token is not set any more, so its field is there to type a new one into.
    expect(page.has('ntfy-token')).toBe(true);
    expect(page.has('ntfy-token-removing')).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('ntfy-saved')));
  });

  it('is taken back by Cancel, and the focus goes to the card', async () => {
    const page = open(configured());

    await ready(page);
    await click(page, 'telegram-token-remove');
    await click(page, 'telegram-cancel');
    await settled();

    expect(page.has('telegram-token-removing')).toBe(false);
    expect(page.has('telegram-token-set')).toBe(true);
    expect(off(page, 'telegram-save')).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('telegram-token-change')));
  });

  it('cannot be saved from a channel that is on and needs the value, and can from one that is off', async () => {
    const page = open(configured());

    await ready(page);
    await click(page, 'telegram-token-remove');

    expect(off(page, 'telegram-save')).toBe(true);
    expect(text(page, 'telegram-token-needed')).toBe('The channel does not work without this.');
    expect(text(page, 'telegram-fields')).toContain('Fill in the highlighted fields, or turn the channel off.');
    expect(off(page, 'telegram-find-chat')).toBe(true);

    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(off(page, 'telegram-save')).toBe(false));

    // The press of Remove was not taken back by the switch.
    expect(page.has('telegram-token-removing')).toBe(true);
  });

  it('asks for nothing to be typed again when it comes with a new address', async () => {
    const page = open(configured((state) => {
      state.channels.telegram.enabled = false;
    }));

    await ready(page);
    await type(page.q('telegram-api'), 'https://bot-api.example.test');

    expect(off(page, 'telegram-save')).toBe(true);
    await click(page, 'telegram-token-remove');
    expect(off(page, 'telegram-save')).toBe(false);
    await click(page, 'telegram-save');

    expect(page.posted('channel-save')[0]).toMatchObject({api: 'https://bot-api.example.test', secrets: {}});
    expect(page.posted('channel-save')[0].removeSecrets).toEqual(['token']);
  });

  it('is offered at a secret that must be typed again, as the other way out', async () => {
    const page = open(configured((state) => {
      state.channels.ntfy.enabled = false;
    }));

    await ready(page);
    await type(page.q('ntfy-server'), 'https://ntfy.example.test');

    expect(page.has('ntfy-topic-remove')).toBe(true);
    expect(off(page, 'ntfy-save')).toBe(true);
  });
});

describe('the switch of a channel that is set up', () => {
  it('saves at once with the channel and the answer alone, and brings up neither Save nor Cancel', async () => {
    const page = open(configured());

    await ready(page);
    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(page.q('telegram-status').dataset.status).toBe('off'));

    expect(page.posted('channel-save')).toEqual([{id: 'telegram', enabled: false}]);
    expect(off(page, 'telegram-save')).toBe(true);
    expect(off(page, 'telegram-cancel')).toBe(true);
    expect(page.has('telegram-saved')).toBe(false);
    expect(checked(page, 'telegram')).toBe(false);

    await flip(page, 'telegram', true);
    await vi.waitFor(() => expect(page.q('telegram-status').dataset.status).toBe('on'));
    expect(page.posted('channel-save')[1]).toEqual({id: 'telegram', enabled: true});
  });

  it('leaves what is typed and not saved typed and unsaved, and the next Save sends no switch', async () => {
    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-chat'), '777');
    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(page.q('telegram-status').dataset.status).toBe('off'));

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('777');
    expect(off(page, 'telegram-save')).toBe(false);
    expect(off(page, 'telegram-cancel')).toBe(false);

    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.posted('channel-save')).toHaveLength(2));

    expect(page.posted('channel-save')[1].chat).toBe('777');
    expect('enabled' in page.posted('channel-save')[1]).toBe(false);
    expect(page.q('telegram-status').dataset.status).toBe('off');
  });

  it('is busy while the device is asked: it keeps the focus, and Save, Cancel and the test wait', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    page.q('telegram-enabled').focus();
    await flip(page, 'telegram', false);
    await vi.advanceTimersByTimeAsync(400);

    expect(page.q('telegram-enabled').getAttribute('aria-busy')).toBe('true');
    expect(text(page, 'telegram-fields')).not.toContain('Save the changes');
    expect(document.activeElement).toBe(page.q('telegram-enabled'));
    expect(off(page, 'telegram-save')).toBe(true);
    expect(off(page, 'telegram-cancel')).toBe(true);
    expect(off(page, 'telegram-test')).toBe(true);

    release();
    await vi.waitFor(() => expect(page.q('telegram-enabled').getAttribute('aria-busy')).toBe('false'));

    expect(document.activeElement).toBe(page.q('telegram-enabled'));
  });

  it('goes back to what the device holds, and says why, when the device refuses', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.save = json({error: 'internal'}, 500);
    });

    await ready(page);
    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(page.has('telegram-switch-problem')).toBe(true));

    expect(checked(page, 'telegram')).toBe(true);
    expect(text(page, 'telegram-switch-problem')).toMatch(/^The channel was not turned off\. \S/);
    expect(page.q('telegram-status').dataset.status).not.toBe('off');

    current!.save = null;
    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(page.q('telegram-status').dataset.status).toBe('off'));
    expect(page.has('telegram-switch-problem')).toBe(false);
  });

  it('takes the first of two quick presses of one switch, and not the second', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await flip(page, 'ntfy', false);
    await flip(page, 'ntfy', true);

    expect(checked(page, 'ntfy')).toBe(false);
    release();
    await vi.waitFor(() => expect(page.q('ntfy-status').dataset.status).toBe('off'));

    expect(page.posted('channel-save')).toEqual([{id: 'ntfy', enabled: false}]);
    expect(checked(page, 'ntfy')).toBe(false);
  });

  it('takes the presses of two switches, each for its own channel', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await flip(page, 'telegram', false);
    await flip(page, 'webhook', false);
    release();
    await vi.waitFor(() => expect(page.q('telegram-status').dataset.status).toBe('off'));
    await vi.waitFor(() => expect(page.q('webhook-status').dataset.status).toBe('off'));

    expect(page.q('ntfy-status').dataset.status).not.toBe('off');
    expect(page.posted('channel-save').map((body) => body.id).sort()).toEqual(['telegram', 'webhook']);
  });

  it('is not undone by a read that was asked for before the press and answers after it', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    let release = (): void => {};
    const page = open(configured());

    await ready(page);
    current!.stateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(page.count('state')).toBe(2));

    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(page.q('telegram-status').dataset.status).toBe('off'));

    current!.stateGate = null;
    release();
    await vi.advanceTimersByTimeAsync(50);

    expect(page.q('telegram-status').dataset.status).toBe('off');
    expect(checked(page, 'telegram')).toBe(false);
  });
});

describe('a card that is asked something', () => {
  it('does not change its look while a switch is pressed and answered at once', async () => {
    fakeTimers();

    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-chat'), '777');

    const seen = watch(page, 'channel-telegram');

    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(page.q('telegram-status').dataset.status).toBe('off'));
    await vi.advanceTimersByTimeAsync(0);

    // Only the switch and the badge beside the name change.
    expect(looks(seen.stop())).toEqual([]);
    expect([...new Set(seen.changes.map((change) => change.split(':')[0]))].sort()).toEqual([
      'telegram-enabled',
      'telegram-status',
    ]);
    expect(seen.texts.filter((text) => /Saving|Sending|Searching/.test(text))).toEqual([]);
  });

  it('lets what is typed be typed while a switch is asked, and keeps it through the answer', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await flip(page, 'telegram', false);
    await type(page.q('telegram-chat'), '777');
    await type(page.q('telegram-chat'), '7777');
    release();
    await vi.waitFor(() => expect(page.q('telegram-status').dataset.status).toBe('off'));

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('7777');
    expect(off(page, 'telegram-save')).toBe(false);
  });

  it('runs a press of Save that comes while the switch is asked once, after the answer', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await type(page.q('telegram-chat'), '777');
    await flip(page, 'telegram', false);
    await click(page, 'telegram-save');
    await click(page, 'telegram-save');

    expect(page.posted('channel-save')).toEqual([{id: 'telegram', enabled: false}]);

    release();
    await vi.waitFor(() => expect(page.posted('channel-save')).toHaveLength(2));
    await settled();

    expect(page.posted('channel-save')[1].chat).toBe('777');
    expect('enabled' in page.posted('channel-save')[1]).toBe(false);
    expect(page.posted('channel-save')).toHaveLength(2);
  });

  it('runs a press of Cancel, Test or Find chat that comes while the switch is asked once, after the answer', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await flip(page, 'telegram', false);
    await click(page, 'telegram-test');
    await click(page, 'telegram-test');
    await click(page, 'telegram-find-chat');
    await click(page, 'telegram-find-chat');

    expect(page.count('channel-test')).toBe(0);
    expect(page.count('telegram-chats')).toBe(0);

    release();
    await vi.waitFor(() => expect(page.count('channel-test')).toBe(1));
    await vi.waitFor(() => expect(page.count('telegram-chats')).toBe(1));
    await settled();

    expect(page.count('channel-test')).toBe(1);
    expect(page.count('telegram-chats')).toBe(1);
  });

  it('takes a press of Cancel that comes while the switch is asked after the answer too', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await type(page.q('telegram-chat'), '777');
    await flip(page, 'telegram', false);
    await click(page, 'telegram-cancel');

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('777');
    release();
    await vi.waitFor(() => expect((page.q('telegram-chat') as HTMLInputElement).value).not.toBe('777'));
  });

  it('shows that the switch is asked only after 400 ms, and then lets the buttons wait', async () => {
    fakeTimers();

    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await flip(page, 'telegram', false);
    await vi.advanceTimersByTimeAsync(399);

    expect(page.q('telegram-enabled').getAttribute('aria-busy')).toBe('false');
    expect(off(page, 'telegram-test')).toBe(false);

    await vi.advanceTimersByTimeAsync(1);

    expect(page.q('telegram-enabled').getAttribute('aria-busy')).toBe('true');
    expect(off(page, 'telegram-test')).toBe(true);

    release();
    await vi.waitFor(() => expect(page.q('telegram-enabled').getAttribute('aria-busy')).toBe('false'));
    expect(off(page, 'telegram-test')).toBe(false);
  });

  it('does not grey the card or say "Saving" for a save that is answered at once', async () => {
    fakeTimers();

    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-chat'), '777');

    const seen = watch(page, 'channel-telegram');

    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.has('telegram-saved')).toBe(true));
    await vi.advanceTimersByTimeAsync(0);
    seen.stop();

    // Save and Cancel go gray because there is nothing to save any more, and Test is offered; nothing else changes.
    expect(looks(seen.changes, ['telegram-save:disabled', 'telegram-cancel:disabled', 'telegram-test:disabled']))
      .toEqual([]);
    expect(seen.texts.filter((text) => /Saving/.test(text))).toEqual([]);
  });

  it('keeps the fields from taking what a slow save would throw away, and greys the card after 400 ms', async () => {
    fakeTimers();

    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await type(page.q('telegram-chat'), '777');
    await click(page, 'telegram-save');
    await vi.advanceTimersByTimeAsync(399);

    const chat = page.q('telegram-chat') as HTMLElement & {readonly: boolean; disabled: boolean};

    expect(chat.readonly).toBe(true);
    expect(chat.disabled).toBe(false);
    expect(off(page, 'telegram-test')).toBe(true);
    expect(text(page, 'channel-telegram')).not.toContain('Saving');

    await vi.advanceTimersByTimeAsync(1);
    expect(chat.disabled).toBe(true);
    expect(text(page, 'channel-telegram')).toContain('Saving');

    release();
    await vi.waitFor(() => expect(page.has('telegram-saved')).toBe(true));
    expect(chat.readonly).toBe(false);
    expect(chat.disabled).toBe(false);
  });

  it('does not grey the card or say "Sending" or "Searching" for a test or a search that is answered at once', async () => {
    fakeTimers();

    const page = open(configured());

    await ready(page);

    const seen = watch(page, 'channel-telegram');

    await click(page, 'telegram-test');
    await vi.waitFor(() => expect(page.has('telegram-test-result')).toBe(true));
    await click(page, 'telegram-find-chat');
    await vi.waitFor(() => expect(page.count('telegram-chats')).toBe(1));
    await vi.advanceTimersByTimeAsync(0);
    seen.stop();

    expect(looks(seen.changes)).toEqual([]);
    expect(seen.texts.filter((value) => /Sending|Searching/.test(value))).toEqual([]);
  });
});

describe('the general settings, asked at once', () => {
  it('lets two quick changes both go, the second with the first in it, and never greys the card', async () => {
    fakeTimers();

    let release = (): void => {};
    const page = open((backend) => {
      backend.settingsGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);

    const seen = watch(page, 'general-card');

    await choose(page.q('general-language'), 'ru');
    (page.q('general-restart') as HTMLElement & {checked: boolean}).checked = false;
    page.q('general-restart').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();

    expect(page.posted('settings')).toEqual([{language: 'ru', restartNotice: true}]);
    expect((page.q('general-restart') as HTMLElement & {checked: boolean}).checked).toBe(false);

    release();
    await vi.waitFor(() => expect(page.posted('settings')).toHaveLength(2));
    await vi.waitFor(() => expect(text(page, 'general-saved')).toBe('Saved'));
    await vi.advanceTimersByTimeAsync(0);
    seen.stop();

    expect(page.posted('settings')[1]).toEqual({language: 'ru', restartNotice: false});
    expect(looks(seen.changes)).toEqual([]);
    expect((page.q('general-restart') as HTMLElement & {checked: boolean}).checked).toBe(false);
    expect((page.q('general-language') as HTMLElement & {value: string}).value).toBe('ru');
  });

  it('is not undone by a read that was asked for before the change and answers after it', async () => {
    fakeTimers();

    let release = (): void => {};
    const page = open();

    await ready(page);
    current!.stateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(page.count('state')).toBe(2));

    await choose(page.q('general-language'), 'ru');
    await vi.waitFor(() => expect(text(page, 'general-saved')).toBe('Saved'));

    current!.stateGate = null;
    release();
    await vi.advanceTimersByTimeAsync(50);

    expect((page.q('general-language') as HTMLElement & {value: string}).value).toBe('ru');
  });

  it('shows what the device holds when it did not take a change', async () => {
    const page = open((backend) => {
      backend.general = json({error: 'invalid'}, 422);
    });

    await ready(page);
    (page.q('general-restart') as HTMLElement & {checked: boolean}).checked = false;
    page.q('general-restart').dispatchEvent(new Event('change', {bubbles: true}));
    await vi.waitFor(() => expect(page.has('general-failed')).toBe(true));

    expect((page.q('general-restart') as HTMLElement & {checked: boolean}).checked).toBe(true);
  });
});

describe('the mark "Saved" in the heading of the card "Messages"', () => {
  const changeRestart = async (page: Mounted, on: boolean): Promise<void> => {
    (page.q('general-restart') as HTMLElement & {checked: boolean}).checked = on;
    page.q('general-restart').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();
  };

  it('is a check mark and the word at the right end of the heading line, and the line under the hint is gone', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    expect(markShown(page)).toBe(false);

    await choose(page.q('general-language'), 'ru');
    await vi.waitFor(() => expect(markShown(page)).toBe(true));

    const mark = page.q('general-saved-mark');

    expect(mark.parentElement).toBe(page.q('general-card').querySelector('.head'));
    expect(mark.parentElement?.querySelector('#general-title')).not.toBeNull();
    expect(mark.getAttribute('aria-hidden')).toBe('true');
    expect(mark.querySelector('mndw-icon')?.getAttribute('name')).toBe('check');
    expect(mark.textContent?.trim()).toBe('Saved');
    expect(page.q('general-card').querySelectorAll('p').length).toBe(1);
  });

  it('goes 3 seconds after the last answer, and a new answer starts the 3 seconds again', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    await changeRestart(page, false);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));

    await vi.advanceTimersByTimeAsync(2000);
    await changeRestart(page, true);
    await vi.waitFor(() => expect(page.count('settings')).toBe(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(markShown(page)).toBe(true);

    await vi.advanceTimersByTimeAsync(2999);
    expect(markShown(page)).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(markShown(page)).toBe(false);
  });

  it('stays while a quick answer comes, and goes until the answer comes when the device takes over 400 ms', async () => {
    fakeTimers();

    let release = (): void => {};
    const page = open();

    await ready(page);
    await changeRestart(page, false);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));

    current!.settingsGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await changeRestart(page, true);
    await vi.advanceTimersByTimeAsync(399);
    expect(markShown(page)).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(markShown(page)).toBe(false);

    release();
    await vi.waitFor(() => expect(markShown(page)).toBe(true));
  });

  it('changes nothing in the card but the mark and the text for a screen reader', async () => {
    fakeTimers();

    const page = open();

    await ready(page);

    const seen = watch(page, 'general-card');

    await changeRestart(page, false);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));
    await vi.advanceTimersByTimeAsync(3000);
    seen.stop();

    expect(
      seen.changes.filter((change) =>
        !/^(general-saved-mark:data-shown|general-saved:text|general-restart:[\w-]+)$/.test(change)
      ),
    )
      .toEqual([]);
  });

  it('is read once for each saved change, by an element that stays and whose text changes', async () => {
    fakeTimers();

    const page = open();

    await ready(page);

    const status = page.q('general-saved');
    const heard: string[] = [];
    const observer = new MutationObserver(() => heard.push(status.textContent ?? ''));

    observer.observe(status, {childList: true, characterData: true, subtree: true});
    expect(status.getAttribute('role')).toBe('status');

    await changeRestart(page, false);
    await vi.waitFor(() => expect(text(page, 'general-saved')).toBe('Saved'));
    await changeRestart(page, true);
    await vi.waitFor(() => expect(page.count('settings')).toBe(2));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3000);
    observer.disconnect();

    expect(page.q('general-saved')).toBe(status);
    // Emptied when a change is sent, "Saved" when it is answered, and empty again when the mark goes (which is not read).
    expect(heard).toEqual(['Saved', '', 'Saved', '']);
  });

  it('is replaced by the error, and never shown with it', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    await changeRestart(page, false);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));

    const together: boolean[] = [];
    const observer = new MutationObserver(() => {
      together.push(page.has('general-failed') && markShown(page));
    });

    observer.observe(page.q('general-card'), {childList: true, attributes: true, subtree: true});
    current!.general = json({error: 'invalid'}, 422);
    await changeRestart(page, true);
    await vi.waitFor(() => expect(page.has('general-failed')).toBe(true));

    expect(markShown(page)).toBe(false);
    expect(text(page, 'general-saved')).toBe('');

    // The error stays until the next change, however long that takes.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.has('general-failed')).toBe(true);

    current!.general = null;
    await changeRestart(page, false);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));
    observer.disconnect();

    expect(page.has('general-failed')).toBe(false);
    expect(together).not.toContain(true);
  });

  it('ends its timer when the page is closed', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    await changeRestart(page, false);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await page.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fades out only when motion is allowed', () => {
    const source = readFileSync('src/components/GeneralCard.svelte', 'utf8');

    expect(source).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.mark \{\s*transition: none;/);
  });
});
