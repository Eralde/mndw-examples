<script lang="ts">
import {onMount} from 'svelte';
import type {PagePluginContext} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';
import ChannelCard from './components/ChannelCard.svelte';
import DiagnosticsCard from './components/DiagnosticsCard.svelte';
import GeneralCard from './components/GeneralCard.svelte';
import KindsCard from './components/KindsCard.svelte';
import {
  CHANNEL_IDS,
  type ChannelId,
  type ChannelInput,
  type ChannelState,
  type ChatSearch,
  type Diagnostics,
  type KindsChange,
  type Language,
  type Reply,
  type SendResult,
  type Snapshot,
} from './model/api';
import {CHANNELS} from './model/channels';
import {NotifyClient} from './services/notify-client';

// The state is read often enough that a message that waits, a retry and a stop show up while the page is open.
const POLL_MS = 5000;

let {context}: {context: PagePluginContext} = $props();
// svelte-ignore state_referenced_locally
const translator = createTranslator(context.i18n);
// svelte-ignore state_referenced_locally
const client = new NotifyClient(context.backend);

type Availability = 'loading' | 'ready' | 'down';

let availability = $state<Availability>('loading');
let snapshot = $state<Snapshot | null>(null);
let diagnostics = $state<Diagnostics | null>(null);
let diagnosticsFailed = $state(false);
let timer: ReturnType<typeof setTimeout> | null = null;
let stopped = false;
let failedReads = 0;
// A read that was asked for before a change the page made itself is about the old state: it may not undo the change.
// `clock` numbers the reads and the changes, and `wrote` holds the number of the last change of each channel.
let clock = 0;
const wrote: Partial<Record<ChannelId | 'general' | 'kinds', number>> = {};

// One read that fails on a slow link is not news: the cards are locked, and the notice shown, after two in a row (or
// at once when there is nothing on the page yet). A locked card takes the focus away from a field that is typed in.
async function refresh(): Promise<void> {
  const asked = ++clock;

  try {
    const read = await client.state();

    snapshot = keepNewer(read, asked);
    availability = 'ready';
    failedReads = 0;
  } catch {
    failedReads += 1;

    if (failedReads >= 2 || snapshot === null) {
      availability = 'down';
    }
  }
}

const keepNewer = (read: Snapshot, asked: number): Snapshot => {
  if (snapshot === null) {
    return read;
  }

  const channels = {...read.channels};
  const general = (wrote.general ?? 0) > asked ? {language: snapshot.language} : {};
  const kinds = (wrote.kinds ?? 0) > asked
    ? {kinds: snapshot.kinds, noticePlugins: snapshot.noticePlugins}
    : {};

  for (const id of CHANNEL_IDS) {
    if ((wrote[id] ?? 0) > asked) {
      channels[id] = snapshot.channels[id];
    }
  }

  return {...read, ...general, ...kinds, channels};
};

async function loadDiagnostics(): Promise<void> {
  try {
    diagnostics = await client.diagnostics();
    diagnosticsFailed = false;
  } catch {
    diagnosticsFailed = true;
  }
}

async function poll(): Promise<void> {
  await refresh();

  if (!stopped) {
    timer = setTimeout(() => void poll(), POLL_MS);
  }
}

onMount(() => {
  void poll();
  void loadDiagnostics();

  return () => {
    stopped = true;

    if (timer !== null) {
      clearTimeout(timer);
    }
  };
});

const withChannel = (id: ChannelId, next: ChannelState): void => {
  wrote[id] = ++clock;

  if (snapshot !== null) {
    snapshot = {...snapshot, channels: {...snapshot.channels, [id]: next}};
  }
};

async function saveChannel(input: ChannelInput): Promise<Reply<ChannelState>> {
  const reply = await client.saveChannel(input);

  if (reply.ok) {
    withChannel(input.id, reply.value);
    void loadDiagnostics();
  }

  return reply;
}

async function switchChannel(id: ChannelId, enabled: boolean): Promise<Reply<ChannelState>> {
  const reply = await client.setEnabled(id, enabled);

  if (reply.ok) {
    withChannel(id, reply.value);
    void loadDiagnostics();
  }

  return reply;
}

async function testChannel(id: ChannelId): Promise<Reply<SendResult>> {
  const reply = await client.test(id);

  // The test changes the last success or error of the channel.
  await refresh();
  void loadDiagnostics();

  return reply;
}

async function discard(id: ChannelId): Promise<boolean> {
  const reply = await client.discard(id);

  if (reply.ok) {
    withChannel(id, reply.value);
    void loadDiagnostics();
  }

  return reply.ok;
}

async function resetChannel(id: ChannelId): Promise<Reply<ChannelState>> {
  const reply = await client.resetChannel(id);

  if (reply.ok) {
    withChannel(id, reply.value);
    void loadDiagnostics();
  }

  return reply;
}

async function findChats(input: {token?: string; api: string; proxy: string}): Promise<Reply<ChatSearch>> {
  return await client.findChats(input);
}

async function saveGeneral(general: {language: Language}): Promise<boolean> {
  const asked = ++clock;
  const reply = await client.saveGeneral(general);

  if (reply.ok) {
    // A channel that was changed while this was on its way stays as it is.
    snapshot = keepNewer(reply.value, asked);
    wrote.general = ++clock;
  }

  return reply.ok;
}

async function saveKinds(change: KindsChange): Promise<boolean> {
  const asked = ++clock;
  const reply = await client.saveKinds(change);

  if (reply.ok) {
    snapshot = keepNewer(reply.value, asked);
    wrote.kinds = ++clock;
  }

  return reply.ok;
}
</script>

<div
  class="notifications"
  data-testid="notifier"
>
  {#if availability === 'down'}
    <mndw-status-notice
      tone="warning"
      data-testid="backend-down"
    >{$translator.t('access.down')}</mndw-status-notice>
  {/if}

  {#if snapshot !== null}
    <!-- What was read last stays on the page, but nothing in it can be pressed while the device does not answer. -->
    <div
      class={['cards', availability === 'down' && 'stale']}
      inert={availability === 'down'}
      data-testid="cards"
    >
      {#if snapshot.wget === 'none'}
        <mndw-status-notice
          tone="warning"
          data-testid="no-wget"
        >{$translator.t('access.no-wget')}</mndw-status-notice>
      {/if}

      <GeneralCard
        language={snapshot.language}
        i18n={$translator}
        onSave={saveGeneral}
      />

      <KindsCard
        kinds={snapshot.kinds}
        plugins={snapshot.noticePlugins}
        channelSetUp={CHANNEL_IDS.some((id) => snapshot?.channels[id].configured === true)}
        i18n={$translator}
        onChange={saveKinds}
      />

      <div
        class="card"
        data-testid="channels-card"
      >
        <mndw-accordion
          multiple
          chevron="start"
        >
          {#each CHANNEL_IDS as id (id)}
            <ChannelCard
              def={CHANNELS[id]}
              channel={snapshot.channels[id]}
              now={snapshot.now}
              i18n={$translator}
              noWget={snapshot.wget === 'none'}
              onSave={saveChannel}
              onSwitch={(enabled) => switchChannel(id, enabled)}
              onTest={() => testChannel(id)}
              onDiscard={() => discard(id)}
              onReset={() => resetChannel(id)}
              overlay={context.overlay}
              onFindChats={findChats}
            />
          {/each}
        </mndw-accordion>
      </div>

      <DiagnosticsCard
        {diagnostics}
        failed={diagnosticsFailed}
        i18n={$translator}
        onRefresh={() => void loadDiagnostics()}
      />
    </div>
  {/if}
</div>

<style>
.notifications {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-4);
  box-sizing: border-box;
  max-width: 56rem;
  min-width: 0;
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.cards {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-4);
}

.card {
  padding: var(--mndw-space-2) var(--mndw-space-4);
  border: var(--mndw-border-w) solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  background: var(--mndw-surface-raised);
  box-shadow: var(--mndw-shadow-1);
}

.stale {
  opacity: 0.5;
}
</style>
