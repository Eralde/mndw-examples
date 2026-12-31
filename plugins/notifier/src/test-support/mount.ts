import {settled} from 'svelte';
import type {PluginInstance} from '@mndw/sdk';
import {
  type TestBackend,
  type TestBackendRoute,
  type TestPluginContext,
  createTestBackend,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import {createInstance} from '../index';
import type {ChannelId} from '../model/api';
import {CHANNELS} from '../model/channels';
import {en} from './catalogs';
import {type Body, golden, json} from './wire';

/** What the backend's routes answer, changeable between the steps of a test. */
export interface Backend {
  state: Body;
  diagnostics: Body;
  /** Answers of the routes; null means the route works as the backend would. */
  save: Response | ((body: Body) => Response | null) | null;
  test: Response | null;
  chats: Response | null;
  general: Response | null;
  /** The answer to the next save of the general settings only; the ones after it work as the backend would. */
  generalOnce: Response | null;
  discard: Response | null;
  /** The answer to removing the settings of a channel; null means the device does it. */
  reset: Response | null;
  /** While set, removing the settings waits for it before it answers. */
  resetGate: Promise<void> | null;
  /** While set, a test waits for it before it answers. */
  testGate: Promise<void> | null;
  /** While set, a save of the general settings waits for it before it answers. */
  settingsGate: Promise<void> | null;
  /** While set, a save waits for it before it answers. */
  saveGate: Promise<void> | null;
  /** While set, a read of the state waits for it, and answers with the state as it was when it was asked. */
  stateGate: Promise<void> | null;
  down: TestBackendRoute | null;
}

export function backendWith(change?: (backend: Backend) => void): Backend {
  const backend: Backend = {
    state: golden('state-empty'),
    diagnostics: golden('diagnostics'),
    save: null,
    test: null,
    chats: null,
    general: null,
    generalOnce: null,
    discard: null,
    reset: null,
    resetGate: null,
    testGate: null,
    saveGate: null,
    settingsGate: null,
    stateGate: null,
    down: null,
  };

  change?.(backend);

  return backend;
}

/** What a save does on the device: the values are kept, and a secret that was typed becomes "set". */
function applySave(state: Body, input: Body): Body {
  const channel = state.channels[input.id as string] as Body;
  const {id: _id, enabled, secrets, removeSecrets, ...values} = input;

  if (typeof enabled === 'boolean') {
    channel.enabled = enabled;
  }

  for (const [name, value] of Object.entries(values)) {
    channel[name] = value;
  }

  for (const [name, value] of Object.entries((secrets ?? {}) as Record<string, string>)) {
    channel.secrets[name] = value !== '';
  }

  for (const name of (removeSecrets ?? []) as string[]) {
    channel.secrets[name] = false;
  }

  // As on the device: a channel is set up when everything it needs to send is there.
  const def = CHANNELS[input.id as ChannelId];

  channel.configured = def.fields.every((field) => {
    if (field.secret === true) {
      return field.optional === true || channel.secrets[field.name] === true;
    }

    return !['chat', 'label'].includes(field.name) || String(channel[field.name] ?? '').trim() !== '';
  });

  return channel;
}

/** What a change of the kinds does on the device: only what it names changes. */
function applyKinds(state: Body, change: Body): void {
  for (const [id, part] of Object.entries(change)) {
    const {plugins, ...values} = part as Body;

    Object.assign(state.kinds[id], values);

    for (const [plugin, on] of Object.entries((plugins ?? {}) as Record<string, boolean>)) {
      const known = (state.noticePlugins as Body[]).find((item) => item.id === plugin);

      if (known !== undefined) {
        known.on = on;
      }
    }
  }
}

export interface Mounted {
  host: HTMLElement;
  backend: TestBackend;
  fixture: TestPluginContext;
  instance: PluginInstance;
  /** The bodies posted to a route, in order. */
  posted: (route: string) => any[];
  count: (route: string) => number;
  q: (testId: string) => HTMLElement;
  has: (testId: string) => boolean;
  unmount: () => Promise<void>;
}

export function mountPage(state: Backend): Mounted {
  const backend = createTestBackend({
    'state': async (call) => {
      if (state.down !== null) {
        return typeof state.down === 'function' ? state.down(call) : state.down;
      }

      const gate = state.stateGate;
      const asked = structuredClone(state.state);

      await gate;

      return gate === null ? state.state : asked;
    },
    'diagnostics': () => state.diagnostics,
    'settings': async (call) => {
      await state.settingsGate;

      if (state.generalOnce !== null) {
        const once = state.generalOnce;

        state.generalOnce = null;

        return once;
      }

      if (state.general !== null) {
        return state.general;
      }

      const {kinds, ...general} = call.options.body as Body;

      state.state = {...state.state, ...general};

      if (kinds !== undefined) {
        applyKinds(state.state, kinds as Body);
      }

      return state.state;
    },
    'channel-save': async (call) => {
      await state.saveGate;

      const refusal = typeof state.save === 'function' ? state.save(call.options.body as Body) : state.save;

      if (refusal !== null) {
        return refusal;
      }

      return applySave(state.state, call.options.body as Body);
    },
    'channel-test': async () => {
      await state.testGate;

      return state.test ?? json({ok: true});
    },
    'channel-clear': (call) => {
      if (state.discard !== null) {
        return state.discard;
      }

      const channel = state.state.channels[(call.options.body as Body).id] as Body;

      channel.waiting = 0;
      delete channel.oldest;
      delete channel.nextTryAt;

      return channel;
    },
    'channel-reset': async (call) => {
      await state.resetGate;

      if (state.reset !== null) {
        return state.reset;
      }

      const id = (call.options.body as Body).id as string;
      const clean = golden('state-empty').channels[id] as Body;

      state.state.channels[id] = clean;

      return clean;
    },
    'telegram-chats': () => state.chats ?? json({ok: true, chats: []}),
  });
  const fixture = createTestPluginContext({kind: 'page', i18n: en, backend});
  const host = document.createElement('div');

  document.body.append(host);

  const instance = createInstance(host, fixture.context);

  return {
    host,
    backend,
    fixture,
    instance,
    posted: (name) => backend.callsOf('fetch').filter((call) => call.id === name).map((call) => call.options.body),
    count: (name) => backend.callsOf('fetch').filter((call) => call.id === name).length,
    q: (testId) => {
      const found = host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

      if (found === null) {
        throw new Error(`no element with data-testid="${testId}"`);
      }

      return found;
    },
    has: (testId) => host.querySelector(`[data-testid="${testId}"]`) !== null,
    unmount: async () => {
      await instance.unmount();
      fixture.unmount();
      host.remove();
    },
  };
}

/** Types into a field the way the element reports it. */
export async function type(element: HTMLElement, value: string): Promise<void> {
  (element as HTMLElement & {value: string}).value = value;
  element.dispatchEvent(new Event('input', {bubbles: true}));
  await settled();
}

export async function choose(element: HTMLElement, value: string): Promise<void> {
  (element as HTMLElement & {value: string}).value = value;
  element.dispatchEvent(new Event('change', {bubbles: true}));
  await settled();
}
