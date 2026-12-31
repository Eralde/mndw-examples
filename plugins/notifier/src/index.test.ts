import {readFileSync} from 'node:fs';
import {settled} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {type TestOverlayConfirm, testBackendErrors} from '@mndw/sdk/testing';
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

const markShown = (page: Mounted): boolean => page.q('kinds-saved-mark').dataset.shown === 'true';

/** Presses a channel's switch the way a person does. */
const flip = async (page: Mounted, id: string, on: boolean): Promise<void> => {
  (page.q(`${id}-enabled`) as HTMLElement & {checked: boolean}).checked = on;
  page.q(`${id}-enabled`).dispatchEvent(new Event('change', {bubbles: true}));
  await settled();
};

/**
 * Waits until the page has taken in the answers of the given number of saves that went through: each one makes the
 * page read the diagnostics again, after the card has the answer.
 */
const answered = async (page: Mounted, saves: number): Promise<void> => {
  await vi.waitFor(() => expect(page.count('diagnostics')).toBe(saves + 1));
  await settled();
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

type Row = HTMLElement & {open: boolean; updateComplete: Promise<boolean>};

/** Whether the row of a channel is open. */
const rowOpen = (page: Mounted, id: string): boolean => (page.q(`channel-${id}`) as Row).open;

/** Opens or folds a row with the button of its title, the way a person does. */
const toggleRow = async (page: Mounted, id: string): Promise<void> => {
  const row = page.q(`channel-${id}`) as Row;

  row.shadowRoot?.querySelector<HTMLElement>('[part="trigger"]')?.click();
  await settled();
  await row.updateComplete;
};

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
      expect(page.has(`${id}-enabled`)).toBe(false);
      expect(off(page, `${id}-save`)).toBe(true);
      expect(off(page, `${id}-test`)).toBe(true);
    }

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

  it('saves a channel with what was typed, sends the secret once, shows only that it is set, and leaves it off', async () => {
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
      api: 'https://api.telegram.org',
      chat: '4242',
      proxy: '',
      secrets: {token: '123456:SECRET_telegram_token'},
      removeSecrets: [],
    }]);
    expect(page.has('telegram-token-set')).toBe(true);
    expect(page.has('telegram-token')).toBe(false);
    expect(page.host.innerHTML).not.toContain('SECRET_telegram_token');
    expect(page.has('telegram-status')).toBe(false);
    expect(page.has('telegram-enabled')).toBe(true);
    expect(checked(page, 'telegram')).toBe(false);
    expect(page.posted('channel-save')).toHaveLength(1);
    // A channel that is set up and off can send a test message.
    expect(off(page, 'telegram-test')).toBe(false);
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
  it('save the language of the messages at once, and nothing else with it', async () => {
    const page = open();

    await ready(page);
    await choose(page.q('general-language'), 'ru');
    await vi.waitFor(() => expect(text(page, 'general-saved')).toBe('Saved'));

    expect(page.posted('settings')).toEqual([{language: 'ru'}]);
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
  it('is a folded row: its name, a Set up button where the switch would be, and no badge', async () => {
    const page = open();

    await ready(page);

    for (const id of ['telegram', 'ntfy', 'webhook']) {
      expect(rowOpen(page, id), id).toBe(false);
      expect(page.has(`${id}-status`), id).toBe(false);
      expect(page.has(`${id}-enabled`), id).toBe(false);
      expect(page.q(`${id}-setup`).textContent).toBe('Set up');
      expect(page.has(`${id}-line`), id).toBe(false);
    }

    expect(text(page, 'channel-telegram')).toContain('Messages come from a bot of your own.');
  });

  it('opens with its button, which goes away, and puts the cursor in the first field', async () => {
    const page = open();

    await ready(page);
    await openSetup(page, 'telegram');

    expect(rowOpen(page, 'telegram')).toBe(true);
    expect(page.has('telegram-setup')).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('telegram-token')));

    expect(rowOpen(page, 'ntfy')).toBe(false);
  });

  it('keeps what was typed when its row is folded and opened again, and the button comes back while it is folded', async () => {
    const page = open();

    await ready(page);
    await openSetup(page, 'telegram');
    await type(page.q('telegram-chat'), '-100777');
    await toggleRow(page, 'telegram');

    expect(rowOpen(page, 'telegram')).toBe(false);
    expect(page.has('telegram-setup')).toBe(true);

    await toggleRow(page, 'telegram');

    expect(page.has('telegram-setup')).toBe(false);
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

    expect(rowOpen(page, 'telegram')).toBe(true);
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

    expect(rowOpen(page, 'telegram')).toBe(true);

    current!.save = null;
    await type(page.q('telegram-chat'), '-100777');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.has('telegram-saved')).toBe(true));

    expect(rowOpen(page, 'telegram')).toBe(true);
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

    expect(rowOpen(page, 'telegram')).toBe(false);
    expect(page.has('telegram-setup')).toBe(true);
    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('');
  });

  it('is folded too once it is set up, with the switch where the button was, also when it is off or stopped', async () => {
    const page = open((backend) => {
      backend.state = golden('state-stopped');
      backend.state.channels.ntfy = {...golden('state-configured').channels.ntfy, enabled: false};
    });

    await ready(page);

    expect(rowOpen(page, 'telegram')).toBe(false);
    expect(page.has('telegram-setup')).toBe(false);
    expect(page.q('telegram-status').dataset.status).toBe('stopped');
    expect(text(page, 'telegram-status')).toBe('Stopped');
    expect(rowOpen(page, 'ntfy')).toBe(false);
    expect(page.has('ntfy-status')).toBe(false);
    expect(checked(page, 'ntfy')).toBe(false);
  });
});

/** Which line the row of a channel says about itself, or null. */
const lineOf = (page: Mounted, id: string): string | null => {
  return page.has(`${id}-line`) ? page.q(`${id}-line`).dataset.line ?? null : null;
};

describe('the rows of the channels', () => {
  it('are rows of one card, all folded, also for channels that are set up', async () => {
    const page = open(configured());

    await ready(page);

    const card = page.q('channels-card');

    expect(card.querySelectorAll('mndw-accordion')).toHaveLength(1);
    expect(card.querySelector('mndw-accordion')?.hasAttribute('multiple')).toBe(true);
    expect([...card.querySelectorAll('mndw-accordion-item')].map((row) => row.getAttribute('data-testid'))).toEqual([
      'channel-telegram',
      'channel-ntfy',
      'channel-webhook',
    ]);

    for (const id of ['telegram', 'ntfy', 'webhook']) {
      expect(rowOpen(page, id), id).toBe(false);
    }
  });

  it('have a switch that works in a folded row and does not open it', async () => {
    const page = open(configured());

    await ready(page);
    await flip(page, 'ntfy', false);
    await answered(page, 1);

    expect(page.posted('channel-save')).toEqual([{id: 'ntfy', enabled: false}]);
    expect(rowOpen(page, 'ntfy')).toBe(false);
    expect(checked(page, 'ntfy')).toBe(false);
  });

  it('open without switching anything, and fold again without losing the switch', async () => {
    const page = open(configured());

    await ready(page);
    await toggleRow(page, 'ntfy');

    expect(rowOpen(page, 'ntfy')).toBe(true);
    expect(checked(page, 'ntfy')).toBe(true);
    expect(page.count('channel-save')).toBe(0);

    await toggleRow(page, 'ntfy');

    expect(rowOpen(page, 'ntfy')).toBe(false);
    expect(page.count('channel-save')).toBe(0);
  });

  it('name the switch by the channel, and show only a waiting or stopped channel as a badge', async () => {
    const page = open((backend) => {
      backend.state = golden('state-stopped');
    });

    await ready(page);

    expect(page.q('telegram-enabled').getAttribute('aria-label')).toBe('Telegram');
    expect(text(page, 'telegram-status')).toBe('Stopped');
    expect(page.has('ntfy-status')).toBe(false);
  });

  it('keep what was typed and not saved while folded, and say so in the row', async () => {
    const page = open(configured());

    await ready(page);
    await toggleRow(page, 'telegram');
    await type(page.q('telegram-chat'), '777');
    await toggleRow(page, 'telegram');

    expect(lineOf(page, 'telegram')).toBe('unsaved');
    expect(text(page, 'telegram-line')).toBe('Unsaved changes');
    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('777');

    await toggleRow(page, 'telegram');

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('777');
    expect(off(page, 'telegram-save')).toBe(false);
    // The open form says it itself, next to Save.
    expect(lineOf(page, 'telegram')).toBe(null);
    expect(text(page, 'telegram-fields')).toContain('Save the changes before you send a test message.');
  });

  it('say that the last save was refused only while folded, and the open form says why', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.save = json({error: 'invalid', code: 'invalid-chat', field: 'chat'}, 422);
    });

    await ready(page);
    await toggleRow(page, 'telegram');
    await type(page.q('telegram-chat'), 'not a chat');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(problemOf(page, 'telegram-chat')).not.toBe(''));

    expect(lineOf(page, 'telegram')).toBe(null);

    await toggleRow(page, 'telegram');

    expect(text(page, 'telegram-line')).toBe('The channel was not saved.');
    expect(lineOf(page, 'telegram')).toBe('refused');
  });

  it('say that sending is stopped, in a folded row only while the form does not say it', async () => {
    const page = open((backend) => {
      backend.state = golden('state-stopped');
    });

    await ready(page);

    expect(lineOf(page, 'telegram')).toBe('stopped');
    expect(text(page, 'telegram-line')).toBe('Sending is stopped until the settings are corrected and saved.');

    await toggleRow(page, 'telegram');

    expect(lineOf(page, 'telegram')).toBe(null);
    expect(text(page, 'telegram-waiting')).toContain('Sending is stopped until the settings are corrected and saved.');
  });

  it('say one line, the first that applies: the switch, a refused save, a stop, changes that are not saved', async () => {
    const page = open((backend) => {
      backend.state = golden('state-stopped');
      backend.save = (body) =>
        'chat' in body ? json({error: 'invalid', code: 'invalid-chat', field: 'chat'}, 422) : null;
    });

    await ready(page);
    await toggleRow(page, 'telegram');
    await type(page.q('telegram-chat'), 'not a chat');
    await toggleRow(page, 'telegram');

    // A stop comes before changes that are not saved.
    expect(lineOf(page, 'telegram')).toBe('stopped');

    await toggleRow(page, 'telegram');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(problemOf(page, 'telegram-chat')).not.toBe(''));
    await toggleRow(page, 'telegram');

    // A refused save comes before a stop.
    expect(lineOf(page, 'telegram')).toBe('refused');

    // A switch that did not go through comes before both.
    current!.save = json({error: 'internal'}, 500);
    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(lineOf(page, 'telegram')).toBe('switch'));

    expect(text(page, 'telegram-line')).toMatch(/^The channel was not turned off\. \S/);

    current!.save = (body) =>
      'chat' in body ? json({error: 'invalid', code: 'invalid-chat', field: 'chat'}, 422) : null;
    await flip(page, 'telegram', false);
    await answered(page, 1);

    expect(lineOf(page, 'telegram')).toBe('refused');

    await toggleRow(page, 'telegram');
    await click(page, 'telegram-cancel');
    await toggleRow(page, 'telegram');

    expect(lineOf(page, 'telegram')).toBe('stopped');
  });

  it('open a folded row for a field that a save refused, and put the focus in that field', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      backend.save = (body) =>
        'chat' in body ? json({error: 'invalid', code: 'invalid-chat', field: 'chat'}, 422) : null;
    });

    await ready(page);
    await toggleRow(page, 'telegram');
    await flip(page, 'telegram', false);
    await type(page.q('telegram-chat'), 'not a chat');
    // The press of Save waits for the answer of the switch, and the row is folded meanwhile.
    await click(page, 'telegram-save');
    await toggleRow(page, 'telegram');

    expect(rowOpen(page, 'telegram')).toBe(false);

    release();
    await vi.waitFor(() => expect(problemOf(page, 'telegram-chat')).not.toBe(''));
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('telegram-chat')));

    expect(rowOpen(page, 'telegram')).toBe(true);
  });

  it('give no focus to a folded row when a queued Cancel has run', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.saveGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await toggleRow(page, 'telegram');
    await flip(page, 'telegram', false);
    await type(page.q('telegram-chat'), '777');
    await click(page, 'telegram-cancel');
    await toggleRow(page, 'telegram');
    release();
    await answered(page, 1);
    await settled();

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('4242');
    expect(rowOpen(page, 'telegram')).toBe(false);
    expect(page.q('channel-telegram').contains(document.activeElement)).toBe(false);
  });
});

/** Presses Remove settings of a channel, and answers the dialog that asks. */
const removeSettings = async (page: Mounted, id: string, answer?: boolean): Promise<void> => {
  await click(page, `${id}-reset`);

  if (answer !== undefined) {
    const asked = (): TestOverlayConfirm | undefined =>
      page.fixture.overlay.confirms.find((confirm) => !confirm.settled);

    await vi.waitFor(() => expect(asked()).toBeDefined());
    asked()?.answer(answer);
    await settled();
  }
};

describe('removing the settings of a channel', () => {
  it('is a button at the end of the open row of a channel that is set up, and not of one that is not', async () => {
    const page = open((backend) => {
      backend.state = golden('state-configured');
      backend.state.channels.webhook = golden('state-empty').channels.webhook;
    });

    await ready(page);

    expect(page.q('telegram-reset').textContent).toBe('Remove settings');
    expect(page.q('telegram-reset').getAttribute('variant')).toBe('danger');
    expect(page.q('telegram-reset').getAttribute('size')).toBe('sm');
    expect(page.q('telegram-fields').lastElementChild?.contains(page.q('telegram-reset'))).toBe(true);
    expect(page.has('webhook-reset')).toBe(false);
  });

  it('asks first, with the name of the channel, and sends nothing before the answer', async () => {
    const page = open(configured());

    await ready(page);
    await removeSettings(page, 'telegram');

    const [asked] = page.fixture.overlay.confirms;

    expect(asked?.options).toMatchObject({
      title: 'Remove the settings of Telegram?',
      confirmLabel: 'Remove settings',
      danger: true,
    });
    expect(asked?.options.message).toBe(
      'The channel turns off. Its settings and waiting messages are removed from the device. '
        + 'To make sure nobody else can use the token, revoke it with @BotFather.',
    );
    expect(page.count('channel-reset')).toBe(0);

    asked?.answer(false);
    await settled();
    await removeSettings(page, 'ntfy', false);

    // The advice about @BotFather is for Telegram only.
    expect(page.fixture.overlay.confirms[1]?.options.message).toBe(
      'The channel turns off. Its settings and waiting messages are removed from the device.',
    );
  });

  it('changes nothing when the dialog is declined, and gives the focus back to the button', async () => {
    const page = open(configured());

    await ready(page);
    await toggleRow(page, 'telegram');
    await type(page.q('telegram-chat'), '777');
    await removeSettings(page, 'telegram', false);

    expect(page.count('channel-reset')).toBe(0);
    expect(rowOpen(page, 'telegram')).toBe(true);
    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('777');
    expect(checked(page, 'telegram')).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('telegram-reset')));
  });

  it('sends one request, and then the row is folded and shows Set up, with the focus on it and nothing typed left', async () => {
    const page = open(configured());

    await ready(page);
    await toggleRow(page, 'telegram');
    await type(page.q('telegram-chat'), '777');
    await removeSettings(page, 'telegram', true);
    await vi.waitFor(() => expect(page.has('telegram-setup')).toBe(true));

    expect(page.posted('channel-reset')).toEqual([{id: 'telegram'}]);
    expect(page.count('channel-save')).toBe(0);
    expect(rowOpen(page, 'telegram')).toBe(false);
    expect(page.has('telegram-enabled')).toBe(false);
    expect(page.has('telegram-line')).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('telegram-setup')));

    await openSetup(page, 'telegram');

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('');
    expect((page.q('telegram-api') as HTMLInputElement).value).toBe('https://api.telegram.org');
    expect(page.has('telegram-token')).toBe(true);
    // The other channels were not touched.
    expect(page.has('ntfy-enabled')).toBe(true);
    expect(page.has('webhook-enabled')).toBe(true);
  });

  it('takes no other press while the request runs', async () => {
    let release = (): void => {};
    const page = open((backend) => {
      configured()(backend);
      backend.resetGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await toggleRow(page, 'telegram');
    await removeSettings(page, 'telegram', true);
    await vi.waitFor(() => expect(page.count('channel-reset')).toBe(1));
    await click(page, 'telegram-test');
    await click(page, 'telegram-reset');
    await type(page.q('telegram-chat'), '777');
    await click(page, 'telegram-save');

    expect(page.count('channel-test')).toBe(0);
    expect(page.count('channel-save')).toBe(0);
    expect(page.fixture.overlay.confirms).toHaveLength(1);

    release();
    await vi.waitFor(() => expect(page.has('telegram-setup')).toBe(true));
  });

  it('says that the settings were not removed, with the reason, and changes nothing', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.reset = json({error: 'internal'}, 500);
    });

    await ready(page);
    await toggleRow(page, 'telegram');
    await type(page.q('telegram-chat'), '777');
    await removeSettings(page, 'telegram', true);
    await vi.waitFor(() => expect(page.has('telegram-reset-problem')).toBe(true));

    expect(text(page, 'telegram-reset-problem')).toMatch(/^The settings were not removed\. \S/);
    expect(page.has('telegram-setup')).toBe(false);
    expect(checked(page, 'telegram')).toBe(true);
    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('777');
    expect(rowOpen(page, 'telegram')).toBe(true);

    // The open row says it under the button; a folded row says that it happened.
    expect(lineOf(page, 'telegram')).toBeNull();
    await toggleRow(page, 'telegram');
    expect(lineOf(page, 'telegram')).toBe('removal');
    expect(text(page, 'telegram-line')).toBe('The settings were not removed.');
  });

  it('is offered, and works, for a channel that lacks a value but holds a secret: an empty chat, then Save', async () => {
    const page = open(configured((state) => {
      state.channels.telegram.enabled = false;
    }));

    await ready(page);
    await toggleRow(page, 'telegram');
    await type(page.q('telegram-chat'), '');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.has('telegram-saved')).toBe(true));
    await toggleRow(page, 'telegram');

    // The row says "Set up", and the token is still on the device: the only way to take it away is this button.
    expect(page.posted('channel-save')[0].secrets).toEqual({});
    expect(page.has('telegram-setup')).toBe(true);
    await click(page, 'telegram-setup');
    expect(text(page, 'telegram-token-set')).toContain('Set');
    expect(page.has('telegram-reset')).toBe(true);

    await removeSettings(page, 'telegram', true);
    await vi.waitFor(() => expect(page.count('channel-reset')).toBe(1));
    await vi.waitFor(() => expect(page.has('telegram-reset')).toBe(false));
    expect(page.has('telegram-token')).toBe(true);
  });

  it('asks once for two presses before the dialog is answered, and sends one request', async () => {
    const page = open(configured());

    await ready(page);
    await toggleRow(page, 'telegram');
    await click(page, 'telegram-reset');
    await click(page, 'telegram-reset');

    expect(page.fixture.overlay.confirms).toHaveLength(1);

    page.fixture.overlay.confirms[0]?.answer(true);
    await vi.waitFor(() => expect(page.has('telegram-setup')).toBe(true));

    expect(page.count('channel-reset')).toBe(1);
  });

  it('stops saying that the settings were not removed once the person does anything about the channel', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.reset = json({error: 'internal'}, 500);
    });

    await ready(page);
    await toggleRow(page, 'telegram');
    await removeSettings(page, 'telegram', true);
    await vi.waitFor(() => expect(page.has('telegram-reset-problem')).toBe(true));
    await toggleRow(page, 'telegram');
    expect(lineOf(page, 'telegram')).toBe('removal');

    // A switch that goes through.
    await flip(page, 'telegram', false);
    await vi.waitFor(() => expect(lineOf(page, 'telegram')).toBeNull());

    // Typing, and the sentence does not come back when the row is folded.
    await toggleRow(page, 'telegram');
    await removeSettings(page, 'telegram', true);
    await vi.waitFor(() => expect(page.has('telegram-reset-problem'), 'second failure').toBe(true));
    await type(page.q('telegram-chat'), '777');
    expect(page.has('telegram-reset-problem')).toBe(false);
    await toggleRow(page, 'telegram');
    expect(lineOf(page, 'telegram')).toBe('unsaved');
  });

  it('says so when the device does not answer', async () => {
    const page = open((backend) => {
      configured()(backend);
      backend.reset = json({}, 503);
    });

    await ready(page);
    await toggleRow(page, 'ntfy');
    await removeSettings(page, 'ntfy', true);
    await vi.waitFor(() => expect(page.has('ntfy-reset-problem')).toBe(true));

    expect(text(page, 'ntfy-reset-problem')).toBe(
      'The settings were not removed. The notification service did not answer.',
    );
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
  it('is offered beside Change only at the secrets that are optional', async () => {
    const page = open(configured());

    await ready(page);

    for (const name of ['telegram-token', 'ntfy-topic', 'ntfy-token', 'webhook-url', 'webhook-header']) {
      expect(page.has(`${name}-change`), name).toBe(true);
    }

    for (const name of ['ntfy-token', 'webhook-header']) {
      expect(page.has(`${name}-remove`), name).toBe(true);
      expect(page.q(`${name}-remove`).getAttribute('aria-label')).toMatch(/^Remove /);
    }

    // A channel cannot do without these; Change replaces them, and Remove settings takes the whole channel away.
    for (const name of ['telegram-token', 'ntfy-topic', 'webhook-url']) {
      expect(page.has(`${name}-remove`), name).toBe(false);
    }
  });

  it('says that the value will go, and takes the focus to that sentence', async () => {
    const page = open(configured());

    await ready(page);
    await toggleRow(page, 'ntfy');
    await toggleRow(page, 'webhook');
    await click(page, 'ntfy-token-remove');

    expect(text(page, 'ntfy-token-removing')).toContain('This value will be removed from the device.');
    expect(page.has('ntfy-token-set')).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('ntfy-token-removing')));

    await click(page, 'webhook-header-remove');
    expect(text(page, 'webhook-header-removing')).toContain('This value will be removed from the device.');
  });

  it('leaves the device with Save, as a name to remove and not as an empty value, and the focus goes to the confirmation', async () => {
    const page = open(configured((state) => {
      state.channels.ntfy.enabled = false;
    }));

    await ready(page);
    await toggleRow(page, 'ntfy');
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

  it('can be saved from a channel that is on, because the secret is optional', async () => {
    const page = open(configured());

    await ready(page);
    await toggleRow(page, 'ntfy');
    await click(page, 'ntfy-token-remove');

    expect(off(page, 'ntfy-save')).toBe(false);
  });

  it('is taken back by Cancel, and the focus goes to the first field of the card', async () => {
    const page = open(configured());

    await ready(page);
    await toggleRow(page, 'ntfy');
    await click(page, 'ntfy-token-remove');
    await click(page, 'ntfy-cancel');
    await settled();

    expect(page.has('ntfy-token-removing')).toBe(false);
    expect(page.has('ntfy-token-set')).toBe(true);
    expect(off(page, 'ntfy-save')).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('ntfy-server')));
  });

  it('is a way out of typing an optional secret again when the address changes; the required one is typed again', async () => {
    const page = open(configured((state) => {
      state.channels.ntfy.enabled = false;
    }));

    await ready(page);
    await type(page.q('ntfy-server'), 'https://ntfy.example.test');

    expect(off(page, 'ntfy-save')).toBe(true);
    expect(page.has('ntfy-topic-remove')).toBe(false);
    expect(page.has('ntfy-token-remove')).toBe(true);

    await click(page, 'ntfy-token-remove');
    expect(off(page, 'ntfy-save')).toBe(true);
    await type(page.q('ntfy-topic'), 'a-new-long-topic-name');
    expect(off(page, 'ntfy-save')).toBe(false);
    await click(page, 'ntfy-save');

    expect(page.posted('channel-save')[0]).toMatchObject({
      server: 'https://ntfy.example.test',
      secrets: {topic: 'a-new-long-topic-name'},
      removeSecrets: ['token'],
    });
  });
});

describe('a save that is refused for a secret that shows as Set', () => {
  it('opens the input of that secret, says why there, and gives it the focus', async () => {
    const page = open((backend) => {
      configured((state) => {
        state.channels.telegram.enabled = false;
      })(backend);
      backend.save = json({error: 'invalid', code: 'telegram.invalid-token', field: 'token'}, 422);
    });

    await ready(page);
    await toggleRow(page, 'telegram');
    await type(page.q('telegram-chat'), '777');
    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.has('telegram-token')).toBe(true));

    expect(page.has('telegram-token-set')).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.q('telegram-token')));
  });
});

describe('the switch of a channel that is set up', () => {
  it('saves at once with the channel and the answer alone, and brings up neither Save nor Cancel', async () => {
    const page = open(configured());

    await ready(page);
    await flip(page, 'telegram', false);
    await answered(page, 1);

    expect(page.posted('channel-save')).toEqual([{id: 'telegram', enabled: false}]);
    expect(off(page, 'telegram-save')).toBe(true);
    expect(off(page, 'telegram-cancel')).toBe(true);
    expect(page.has('telegram-saved')).toBe(false);
    expect(checked(page, 'telegram')).toBe(false);

    await flip(page, 'telegram', true);
    await answered(page, 2);

    expect(checked(page, 'telegram')).toBe(true);
    expect(page.posted('channel-save')[1]).toEqual({id: 'telegram', enabled: true});
  });

  it('leaves what is typed and not saved typed and unsaved, and the next Save sends no switch', async () => {
    const page = open(configured());

    await ready(page);
    await type(page.q('telegram-chat'), '777');
    await flip(page, 'telegram', false);
    await answered(page, 1);

    expect((page.q('telegram-chat') as HTMLInputElement).value).toBe('777');
    expect(off(page, 'telegram-save')).toBe(false);
    expect(off(page, 'telegram-cancel')).toBe(false);

    await click(page, 'telegram-save');
    await vi.waitFor(() => expect(page.posted('channel-save')).toHaveLength(2));

    expect(page.posted('channel-save')[1].chat).toBe('777');
    expect('enabled' in page.posted('channel-save')[1]).toBe(false);
    expect(checked(page, 'telegram')).toBe(false);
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
    await vi.waitFor(() => expect(page.has('telegram-line')).toBe(true));

    expect(checked(page, 'telegram')).toBe(true);
    expect(text(page, 'telegram-line')).toMatch(/^The channel was not turned off\. \S/);

    current!.save = null;
    await flip(page, 'telegram', false);
    await answered(page, 1);

    expect(checked(page, 'telegram')).toBe(false);
    expect(page.has('telegram-line')).toBe(false);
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
    await answered(page, 1);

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
    await answered(page, 2);

    expect(checked(page, 'telegram')).toBe(false);
    expect(checked(page, 'webhook')).toBe(false);
    expect(checked(page, 'ntfy')).toBe(true);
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
    await answered(page, 1);

    current!.stateGate = null;
    release();
    await vi.advanceTimersByTimeAsync(50);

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
    await answered(page, 1);
    await vi.advanceTimersByTimeAsync(0);

    // Only the switch beside the name changes.
    expect(looks(seen.stop())).toEqual([]);
    expect([...new Set(seen.changes.map((change) => change.split(':')[0]))].sort()).toEqual(['telegram-enabled']);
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
    await answered(page, 1);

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
});

describe('the mark "Saved" in the heading of the card "What to tell"', () => {
  const changeRestart = async (page: Mounted, on: boolean): Promise<void> => {
    (page.q('kind-restart-switch') as HTMLElement & {checked: boolean}).checked = on;
    page.q('kind-restart-switch').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();
  };

  it('is a check mark and the word at the right end of the heading line', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    expect(markShown(page)).toBe(false);

    await changeRestart(page, true);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));

    const mark = page.q('kinds-saved-mark');

    expect(mark.parentElement).toBe(page.q('kinds-card').querySelector('.head'));
    expect(mark.parentElement?.querySelector('#kinds-title')).not.toBeNull();
    expect(mark.getAttribute('aria-hidden')).toBe('true');
    expect(mark.querySelector('mndw-icon')?.getAttribute('name')).toBe('check');
    expect(mark.textContent?.trim()).toBe('Saved');
  });

  it('goes 3 seconds after the last answer, and a new answer starts the 3 seconds again', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    await changeRestart(page, true);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));

    await vi.advanceTimersByTimeAsync(2000);
    await changeRestart(page, false);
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
    await changeRestart(page, true);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));

    current!.settingsGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await changeRestart(page, false);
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

    const seen = watch(page, 'kinds-card');

    await changeRestart(page, true);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));
    await vi.advanceTimersByTimeAsync(3000);
    seen.stop();

    expect(
      seen.changes.filter((change) =>
        !/^(kinds-saved-mark:data-shown|kinds-saved:text|kind-restart-switch:[\w-]+)$/.test(change)
      ),
    )
      .toEqual([]);
  });

  it('is read once for each saved change, by an element that stays and whose text changes', async () => {
    fakeTimers();

    const page = open();

    await ready(page);

    const status = page.q('kinds-saved');
    const heard: string[] = [];
    const observer = new MutationObserver(() => heard.push(status.textContent ?? ''));

    observer.observe(status, {childList: true, characterData: true, subtree: true});
    expect(status.getAttribute('role')).toBe('status');

    await changeRestart(page, true);
    await vi.waitFor(() => expect(text(page, 'kinds-saved')).toBe('Saved'));
    await changeRestart(page, false);
    await vi.waitFor(() => expect(page.count('settings')).toBe(2));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3000);
    observer.disconnect();

    expect(page.q('kinds-saved')).toBe(status);
    // Emptied when a change is sent, "Saved" when it is answered, and empty again when the mark goes (which is not read).
    expect(heard).toEqual(['Saved', '', 'Saved', '']);
  });

  it('is replaced by the error, and never shown with it', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    await changeRestart(page, true);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));

    const together: boolean[] = [];
    const observer = new MutationObserver(() => {
      together.push(page.has('kinds-failed') && markShown(page));
    });

    observer.observe(page.q('kinds-card'), {childList: true, attributes: true, subtree: true});
    current!.general = json({error: 'invalid'}, 422);
    await changeRestart(page, false);
    await vi.waitFor(() => expect(page.has('kinds-failed')).toBe(true));

    expect(markShown(page)).toBe(false);
    expect(text(page, 'kinds-saved')).toBe('');

    // The error stays until the next change, however long that takes.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.has('kinds-failed')).toBe(true);

    current!.general = null;
    await changeRestart(page, true);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));
    observer.disconnect();

    expect(page.has('kinds-failed')).toBe(false);
    expect(together).not.toContain(true);
  });

  it('says no when one of two quick changes was refused, and shows what the device holds', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    current!.generalOnce = json({error: 'invalid'}, 422);

    const restart = page.q('kind-restart-switch') as HTMLElement & {checked: boolean};
    const storage = page.q('kind-storage-switch') as HTMLElement & {checked: boolean};

    restart.checked = true;
    restart.dispatchEvent(new Event('change', {bubbles: true}));
    storage.checked = true;
    storage.dispatchEvent(new Event('change', {bubbles: true}));
    await settled();
    await vi.waitFor(() => expect(page.has('kinds-failed')).toBe(true));
    await vi.advanceTimersByTimeAsync(5000);

    expect(markShown(page)).toBe(false);
    expect(page.has('kinds-failed')).toBe(true);
    // The device took the second change only.
    await vi.waitFor(() => expect(restart.checked).toBe(false));
    expect(storage.checked).toBe(true);
  });

  it('ends its timer when the page is closed', async () => {
    fakeTimers();

    const page = open();

    await ready(page);
    await changeRestart(page, true);
    await vi.waitFor(() => expect(markShown(page)).toBe(true));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await page.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fades out only when motion is allowed', () => {
    const source = readFileSync('src/components/SavedMark.svelte', 'utf8');

    expect(source).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.mark \{\s*transition: none;/);
  });
});

describe('the card "What to tell"', () => {
  type Flag = HTMLElement & {checked: boolean; disabled: boolean};

  const switchOf = (page: Mounted, testId: string): Flag => page.q(testId) as Flag;

  const press = async (page: Mounted, testId: string, on: boolean): Promise<void> => {
    switchOf(page, testId).checked = on;
    page.q(testId).dispatchEvent(new Event('change', {bubbles: true}));
    await settled();
  };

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

  it('shows every kind switched off on a device that was never set up, each with its words', async () => {
    const page = open();

    await ready(page);

    for (const id of KINDS) {
      expect(switchOf(page, `kind-${id}-switch`).checked, id).toBe(false);
    }

    expect(text(page, 'kind-restart')).toContain('The device restarted');
    expect(text(page, 'kind-restart')).toContain('One message after the device starts.');
    expect(text(page, 'kind-storage')).toContain('Below 5 MB free on /opt.');
    expect(text(page, 'kind-connection')).toContain('The connection to the provider went down or came back');
    expect(text(page, 'kind-connection')).toContain('If the connection is up but the provider itself has no internet');
    expect(text(page, 'kind-connection')).not.toContain('background access');
    expect(
      [...page.q('kinds-card').querySelectorAll('[data-testid^="kind-"][data-testid$="-switch"]')].map((item) =>
        item.getAttribute('data-testid')
      ),
    ).toEqual(KINDS.map((id) => `kind-${id}-switch`));
    expect(text(page, 'kind-clients')).toContain('Needs background access. A client counts as new');
    expect(text(page, 'kind-clients')).not.toContain('extra features');
    expect(text(page, 'kinds-card')).toContain('Each message goes to every channel that is turned on.');
    expect(page.has('kinds-none')).toBe(false);
  });

  it('says in one line that nothing will be sent, to a person who set up a channel and chose nothing', async () => {
    const page = open((backend) => {
      backend.state = golden('state-configured');
    });

    await ready(page);

    expect(text(page, 'kinds-none')).toBe(
      'Nothing is turned on here, so no message will be sent. Turn on what you want to be told about.',
    );

    await press(page, 'kind-storage-switch', true);
    await vi.waitFor(() => expect(page.has('kinds-none')).toBe(false));
  });

  it('sends only what a switch changed, so two switches pressed in a row never undo each other', async () => {
    fakeTimers();

    let release = (): void => {};
    const page = open((backend) => {
      backend.settingsGate = new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await ready(page);
    await press(page, 'kind-extenders-switch', true);
    await press(page, 'kind-storage-switch', true);

    expect(page.posted('settings')).toEqual([{kinds: {extenders: {on: true}}}, {kinds: {storage: {on: true}}}]);
    expect(switchOf(page, 'kind-extenders-switch').checked).toBe(true);

    release();
    await vi.waitFor(() => expect(text(page, 'kinds-saved')).toBe('Saved'));
    await vi.advanceTimersByTimeAsync(5000);

    expect(switchOf(page, 'kind-extenders-switch').checked).toBe(true);
    expect(switchOf(page, 'kind-storage-switch').checked).toBe(true);
    expect(switchOf(page, 'kind-restart-switch').checked).toBe(false);
  });

  it('goes back to what the device holds when it did not take a change, and says so', async () => {
    const page = open((backend) => {
      backend.general = json({error: 'invalid'}, 422);
    });

    await ready(page);
    await press(page, 'kind-restart-switch', true);
    await vi.waitFor(() => expect(page.has('kinds-failed')).toBe(true));

    expect(text(page, 'kinds-failed')).toBe('The setting was not saved.');
    expect(switchOf(page, 'kind-restart-switch').checked).toBe(false);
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

    await press(page, 'kind-connection-switch', true);
    await vi.waitFor(() => expect(text(page, 'kinds-saved')).toBe('Saved'));

    current!.stateGate = null;
    release();
    await vi.advanceTimersByTimeAsync(50);

    expect(switchOf(page, 'kind-connection-switch').checked).toBe(true);
  });

  it('keeps the level and the plugins of the messages from plugins switched off until the kind is on', async () => {
    const page = open((backend) => {
      backend.state.noticePlugins = [{id: 'device-backup', label: 'Backup', on: true}];
    });

    await ready(page);

    const level = page.q('kind-notices-level') as HTMLElement & {value: string; disabled: boolean};

    const group = level.closest('fieldset');

    // The level and the plugins stand under a line, named by the switch they belong to.
    expect(group?.classList.contains('mndw-subfields')).toBe(true);
    expect(group?.getAttribute('aria-label')).toBe('Messages from plugins');
    expect(level.disabled).toBe(true);
    expect(level.value).toBe('warning');
    expect(switchOf(page, 'kind-plugin-device-backup').disabled).toBe(true);
    expect(text(page, 'kind-notices-plugins')).toContain('Backup');

    await press(page, 'kind-notices-switch', true);
    await vi.waitFor(() => expect(level.disabled).toBe(false));
    expect(switchOf(page, 'kind-plugin-device-backup').disabled).toBe(false);
  });

  it('sends the level and the switch of a plugin as changes of their own', async () => {
    const page = open((backend) => {
      backend.state.kinds.notices.on = true;
      backend.state.noticePlugins = [
        {id: 'device-backup', label: 'Backup', on: true},
        {id: 'other', label: 'Other', on: true},
      ];
    });

    await ready(page);
    await choose(page.q('kind-notices-level'), 'error');
    await press(page, 'kind-plugin-other', false);
    await vi.waitFor(() => expect(page.count('settings')).toBe(2));

    expect(page.posted('settings')).toEqual([
      {kinds: {notices: {level: 'error'}}},
      {kinds: {notices: {plugins: {other: false}}}},
    ]);
    await vi.waitFor(() => expect(text(page, 'kinds-saved')).toBe('Saved'));
    expect(switchOf(page, 'kind-plugin-other').checked).toBe(false);
    expect(switchOf(page, 'kind-plugin-device-backup').checked).toBe(true);
  });

  it('lists no plugin before one has written', async () => {
    const page = open();

    await ready(page);

    expect(page.has('kind-notices-plugins')).toBe(false);
  });

  it('always shows clients with a random address, under a line, and disables it while new clients are off', async () => {
    const page = open();

    await ready(page);

    const group = page.q('kind-clients-random').closest('fieldset');

    expect(group?.classList.contains('mndw-subfields')).toBe(true);
    expect(group?.getAttribute('aria-label')).toBe('A new client appeared on the network');
    expect(text(page, 'kind-clients')).toContain('A phone can change such an address');
    expect(off(page, 'kind-clients-random')).toBe(true);

    await press(page, 'kind-clients-switch', true);
    await vi.waitFor(() => expect(off(page, 'kind-clients-random')).toBe(false));
    expect(switchOf(page, 'kind-clients-random').checked).toBe(false);

    await press(page, 'kind-clients-random', true);
    await vi.waitFor(() => expect(page.count('settings')).toBe(2));

    expect(page.posted('settings')[1]).toEqual({kinds: {clients: {random: true}}});

    // What was chosen stays when the kind is switched off.
    await press(page, 'kind-clients-switch', false);
    await vi.waitFor(() => expect(off(page, 'kind-clients-random')).toBe(true));
    expect(switchOf(page, 'kind-clients-random').checked).toBe(true);
  });

  it('ties the hint under a switch to that switch, and gives no hint to the switches without one', async () => {
    const page = open((backend) => {
      backend.state.kinds.clients.on = true;
    });

    await ready(page);

    const described = (testId: string): string | null => {
      const id = page.q(testId).getAttribute('aria-describedby');

      return id === null ? null : (page.q(testId).ownerDocument.getElementById(id)?.textContent ?? null);
    };

    expect(described('kind-restart-switch')).toBe('One message after the device starts.');
    expect(described('kind-notices-switch')).toContain('A plugin can tell you about its own events');
    expect(described('kind-clients-switch')).toContain('Needs background access');
    expect(described('kind-clients-random')).toContain('A phone can change such an address');
    expect(page.q('kind-mndw-updated-switch').hasAttribute('aria-describedby')).toBe(false);
  });

  it('is above the channels and below the language', async () => {
    const page = open();

    await ready(page);

    const order = [...page.q('cards').children].map((child) => child.getAttribute('data-testid'));

    expect(order.indexOf('general-card')).toBeLessThan(order.indexOf('kinds-card'));
    expect(order.indexOf('kinds-card')).toBeLessThan(order.indexOf('channels-card'));
  });

  it('says in the diagnostics how the reading of the event service stands', async () => {
    const page = open((backend) => {
      backend.diagnostics.bus = 'no-service';
    });

    await ready(page);
    await vi.waitFor(() => expect(page.has('diag-bus')).toBe(true));

    expect(text(page, 'diag-bus')).toBe('Not available: the manifest of this plugin does not list the events service');
  });
});
