<script lang="ts">
import {tick} from 'svelte';
import type {OverlayService, Translator} from '@mndw/sdk';
import type {MndwAccordionItem, MndwInput, MndwSelect, MndwSwitch} from '@mndw/ui';
import type {ChannelInput, ChannelState, Chat, ChatSearch, Reply, SendResult} from '../model/api';
import {type ChannelDef, type FieldDef, plainFieldsOf, secretsOf} from '../model/channels';
import {failureText, fieldReasonText, sendReasonText} from '../model/error-text';
import {formatMoment, formatSpan} from '../model/format';

interface Props {
  def: ChannelDef;
  /** What the device holds for the channel; it changes with every poll. */
  channel: ChannelState;
  /** The device's clock when `channel` was read. */
  now: number;
  i18n: Translator;
  /** The device has no wget that can use HTTPS: nothing can be sent. */
  noWget: boolean;
  onSave: (input: ChannelInput) => Promise<Reply<ChannelState>>;
  /** Turns the channel on or off, and nothing else. */
  onSwitch: (enabled: boolean) => Promise<Reply<ChannelState>>;
  onTest: () => Promise<Reply<SendResult>>;
  onDiscard: () => Promise<boolean>;
  /** Takes everything of the channel away from the device, in one request. */
  onReset: () => Promise<Reply<ChannelState>>;
  /** The dialog that asks before the settings are removed. */
  overlay: OverlayService;
  onFindChats: (input: {token?: string; api: string; proxy: string}) => Promise<Reply<ChatSearch>>;
}

let {def, channel, now, i18n, noWget, onSave, onSwitch, onTest, onDiscard, onReset, overlay, onFindChats}: Props =
  $props();

// The channel is fixed for the life of the card.
// svelte-ignore state_referenced_locally
const secrets = secretsOf(def);
// svelte-ignore state_referenced_locally
const plain = plainFieldsOf(def);
// svelte-ignore state_referenced_locally
const id = def.id;

// The form starts from what the device holds and follows the answers of its own saves, not the polls: a poll must
// not take away what someone is typing.
// svelte-ignore state_referenced_locally
let values = $state<Record<string, string>>({...channel.values});
let typed = $state<Record<string, string>>({});
// The person pressed Change on a secret that is set.
let changing = $state<Record<string, boolean>>({});
// The person pressed Remove on a secret that is set: it leaves the device with Save, and Cancel takes it back.
let removing = $state<Record<string, boolean>>({});
let problems = $state<Record<string, string>>({});
let formProblem = $state<string | null>(null);
let working = $state<'save' | 'switch' | 'test' | 'chats' | 'discard' | 'reset' | null>(null);
// Why the settings were not removed, said under the button and, in a folded row, in the line of the row.
let resetProblem = $state<string | null>(null);
// The dialog of Remove settings is open: a second press does not ask again.
let asking = false;
// A device answers in a few milliseconds, and a card that greys out for that long blinks. Nothing shows that the device
// is being asked until it has taken `SLOW_MS`.
const SLOW_MS = 400;
let slow = $state(false);
// Presses of Save, Cancel, Test, Find chat and Remove settings while the switch is asked: they are not lost, and they
// run once, after the answer.
type Press = 'save' | 'cancel' | 'test' | 'find' | 'remove';
let queued: Press[] = [];

$effect(() => {
  slow = false;

  if (working === null) {
    return;
  }

  const timer = setTimeout(() => {
    slow = true;
  }, SLOW_MS);

  return () => clearTimeout(timer);
});

// What the card shows of a request that is running: nothing until it is slow.
const waiting = $derived(working !== null && slow);
// A save takes the form's values back from the answer, so nothing typed while it runs may be taken.
const saving = $derived(working === 'save');
// Whether a press that starts something can start it now.
const free = $derived(working === null);
// What the switch was pressed to while the device is asked, and why the last press did not go through. The switch is
// no part of the form: it takes effect at once and leaves what is typed alone.
let pendingEnabled = $state<boolean | null>(null);
let switchProblem = $state<string | null>(null);
let justSaved = $state(false);
let testResult = $state<{ok: boolean; text: string} | null>(null);
let chats = $state<Chat[] | null>(null);
let chatsProblem = $state<string | null>(null);
// Every row starts folded. It opens when the person opens it, and by itself only for the "Set up" button and for a
// field that a save refused. What was typed in a folded row stays, because the fields stay on the page.
let rowOpen = $state(false);
let fields = $state<HTMLElement | null>(null);
let root = $state<MndwAccordionItem | null>(null);

const adopt = (next: ChannelState): void => {
  values = {...next.values};
  typed = {};
  changing = {};
  removing = {};
  problems = {};
};

const trimmed = (name: string): string => (values[name] ?? '').trim();

// The address of a channel, and the proxy it goes through, are the places its secrets are sent to: a proxy sees all of
// a request that goes to a plain http address.
const addressChanged = $derived(
  (def.address !== undefined && trimmed(def.address) !== channel.values[def.address])
    || trimmed('proxy') !== channel.values.proxy,
);
const replacesAddress = $derived(def.secretAddress !== undefined && (typed[def.secretAddress] ?? '') !== '');
// A new address means the secrets that went to the old one must be typed again.
const mustRepeat = $derived(addressChanged || replacesAddress);
// A secret that is set, and is neither typed again nor removed, must be one or the other when the place it goes to
// changed.
const needsRepeat = (field: FieldDef): boolean => {
  return mustRepeat && channel.secrets[field.name] === true && (typed[field.name] ?? '') === ''
    && removing[field.name] !== true;
};
const secretShown = (field: FieldDef): boolean => {
  return channel.secrets[field.name] !== true || changing[field.name] === true || mustRepeat;
};
const plainChanged = $derived(plain.some((field) => trimmed(field.name) !== channel.values[field.name]));
const dirty = $derived(
  plainChanged || secrets.some((field) => (typed[field.name] ?? '') !== '') || mustRepeat
    || secrets.some((field) => removing[field.name] === true),
);
const switchedOn = $derived(pendingEnabled ?? channel.enabled);
// A channel that is on is never saved without what it sends with, and one that is not set up yet is saved only when it
// is complete. A save never turns a channel on: the switch does.
const needsAll = $derived(!channel.configured || channel.enabled);
// The fields that are missing are marked only on a channel that is on: one that is not set up is not scolded.
const marked = $derived(channel.configured && channel.enabled);

// What a channel that is turned on still lacks: a required value that is empty, or a required secret that is neither
// set nor typed.
const missing = $derived.by((): string[] => {
  const names: string[] = [];

  for (const field of plain) {
    if ((field.name === 'chat' || field.name === 'label') && trimmed(field.name) === '') {
      names.push(field.name);
    }
  }

  for (const field of secrets) {
    const typedHere = (typed[field.name] ?? '') !== '';
    const kept = channel.secrets[field.name] === true && !mustRepeat && removing[field.name] !== true;

    if (field.optional !== true && !typedHere && !kept) {
      names.push(field.name);
    }
  }

  return names;
});
// A new address leaves the secrets that are set empty until they are typed again or removed.
const repeatsMissing = $derived(secrets.some(needsRepeat));
const canSave = $derived(dirty && !repeatsMissing && !(needsAll && missing.length > 0));

// The badge beside the switch names only what the switch does not: messages that wait, and a channel that stopped.
const badge = $derived.by((): 'waiting' | 'stopped' | null => {
  if (!channel.configured || !channel.enabled) {
    return null;
  } else if (channel.stopped !== null) {
    return 'stopped';
  }

  return channel.waiting > 0 ? 'waiting' : null;
});

// Whether the device holds something of the channel that can be removed. A channel that lacks a value (an empty chat
// was saved) may still hold a secret, and Remove settings is the only way to take it away.
const removable = $derived(channel.configured || secrets.some((field) => channel.secrets[field.name] === true));

const canTest = $derived(!dirty && channel.configured && !noWget);
const canFind = $derived(
  id === 'telegram' && !noWget
    && ((typed.token ?? '') !== '' || (channel.secrets.token === true && !mustRepeat && removing.token !== true)),
);

// The one line a row says about itself in `status`, seen when the row is folded too: the first of these that applies.
// What the open form already says is left out, so nothing shows twice: the form words a refused save, a stopped
// channel with waiting messages, changes that are not saved, and the reason the settings were not removed.
type LineKind = 'switch' | 'refused' | 'removal' | 'stopped' | 'unsaved';
const line = $derived.by((): {kind: LineKind; text: string} | null => {
  const formUnsaved = dirty && ((needsAll && missing.length > 0) || channel.configured);

  if (switchProblem !== null) {
    return {kind: 'switch', text: switchProblem};
  } else if ((formProblem !== null || Object.keys(problems).length > 0) && !rowOpen) {
    return {kind: 'refused', text: i18n.t('save.failed')};
  } else if (resetProblem !== null && !rowOpen) {
    return {kind: 'removal', text: i18n.t('reset.failed')};
  } else if (channel.stopped !== null && !(rowOpen && channel.waiting > 0)) {
    return {kind: 'stopped', text: i18n.t('state.stopped')};
  } else if (dirty && !(rowOpen && formUnsaved)) {
    return {kind: 'unsaved', text: i18n.t('channel.unsaved-changes')};
  }

  return null;
});

const lastErrorText = $derived(
  channel.lastError === null ? null : sendReasonText(channel.lastError.code, channel.lastError.http, i18n),
);
const nextTry = $derived(channel.nextTryAt === null ? null : channel.nextTryAt - now);

const touched = (name?: string): void => {
  justSaved = false;
  testResult = null;
  formProblem = null;
  resetProblem = null;

  if (name !== undefined && problems[name] !== undefined) {
    const {[name]: _gone, ...rest} = problems;

    problems = rest;
  }
};

const valueOf = (event: Event): string => (event.currentTarget as MndwInput).value;

const fieldLabel = (field: FieldDef): string => i18n.t(`field.${id}.${field.name}`);
const fieldHint = (field: FieldDef): string => field.hint === true ? i18n.t(`hint.${id}.${field.name}`) : '';

// What the person pressed Save on has to keep the focus somewhere: the Save button is disabled while the request runs
// and after a save that went through. The focus goes to the confirmation, or to the field that was refused (its row
// opens first), or back to Save.
async function save(): Promise<void> {
  if (!canSave || !free) {
    return;
  }

  const outcome = await submit();

  if (outcome === 'saved') {
    await focusIn(`${id}-saved`);
  } else if (outcome === 'failed') {
    await focusIn(`${id}-save`);
  } else {
    await focusIn(`${id}-${outcome}`, true);
  }
}

async function submit(): Promise<'saved' | 'failed' | string> {
  working = 'save';
  problems = {};
  formProblem = null;
  resetProblem = null;
  justSaved = false;

  const inputSecrets: Record<string, string> = {};

  for (const field of secrets) {
    const value = typed[field.name] ?? '';

    if (value !== '') {
      inputSecrets[field.name] = value;
    }
  }

  // A save leaves the switch where it is, so a page that was left open cannot switch it back; the first save of a
  // channel that was not set up leaves it off.
  const input: ChannelInput = {
    id,
    values: Object.fromEntries(
      plain.map((field) => [field.name, field.name === 'priority' ? Number(values[field.name]) : trimmed(field.name)]),
    ),
    secrets: inputSecrets,
    removeSecrets: secrets.filter((field) => removing[field.name] === true).map((field) => field.name),
  };
  let reply: Reply<ChannelState>;

  try {
    reply = await onSave(input);
  } catch {
    working = null;
    formProblem = i18n.t('error.service');

    return 'failed';
  }

  working = null;

  if (reply.ok) {
    adopt(reply.value);
    justSaved = true;
    testResult = null;

    return 'saved';
  }

  const {failure} = reply;

  if (failure.code !== null && failure.field !== null) {
    problems = {[failure.field]: fieldReasonText(id, failure.code, i18n)};

    // A secret that shows as "Set" has no input to say it in: its input opens.
    if (secrets.some((field) => field.name === failure.field)) {
      changing = {...changing, [failure.field]: true};
    }

    return failure.field;
  }

  formProblem = failureText(failure, i18n);

  return 'failed';
}

// The switch asks the device and shows the answer. A press while something else is asked is not taken, and the switch
// goes back to where it was.
async function flip(event: Event): Promise<void> {
  const target = event.currentTarget as MndwSwitch;
  const next = target.checked;

  if (working !== null) {
    target.checked = switchedOn;

    return;
  }

  working = 'switch';
  pendingEnabled = next;
  switchProblem = null;
  resetProblem = null;

  let reply: Reply<ChannelState> | null = null;

  try {
    reply = await onSwitch(next);
  } catch {
    reply = null;
  }

  working = null;
  pendingEnabled = null;

  if (reply?.ok !== true) {
    switchProblem = switchFailure(next, reply);
  }

  await runQueued();
}

const switchFailure = (next: boolean, reply: Reply<ChannelState> | null): string => {
  const lead = i18n.t(next ? 'switch.failed-on' : 'switch.failed-off');

  if (reply === null) {
    return `${lead} ${i18n.t('error.service')}`;
  } else if (!reply.ok && reply.failure.code !== null && reply.failure.field !== null) {
    return `${lead} ${fieldReasonText(id, reply.failure.code, i18n)}`;
  }

  return `${lead} ${reply.ok ? '' : failureText(reply.failure, i18n, 'request')}`.trim();
};

// A press of one of the five buttons: it starts at once when nothing is asked, waits for the answer of the switch, and
// is dropped while anything else is asked (the button does not look pressable then, once the device is slow).
const press = (kind: Press): void => {
  if (working === 'switch') {
    if (!queued.includes(kind)) {
      queued.push(kind);
    }
  } else if (free) {
    void run(kind);
  }
};

const run = async (kind: Press): Promise<void> => {
  if (kind === 'save') {
    await save();
  } else if (kind === 'cancel') {
    cancel();
  } else if (kind === 'test') {
    await test();
  } else if (kind === 'remove') {
    await removeSettings();
  } else {
    await findChat();
  }
};

// Each waiting press runs only if its button would be pressable now.
async function runQueued(): Promise<void> {
  const todo = queued;

  queued = [];

  for (const kind of todo) {
    const pressable = kind === 'save'
      ? canSave
      : kind === 'cancel'
      ? dirty
      : kind === 'test'
      ? canTest
      : kind === 'remove'
      ? removable
      : canFind;

    if (pressable && free) {
      await run(kind);
    }
  }
}

function cancel(): void {
  adopt(channel);
  touched();

  // The Cancel button is disabled now, so the focus goes to the first thing of the card that can take it, if the row is
  // open: the focus never goes into a folded row.
  if (channel.configured && rowOpen) {
    void tick().then(() => fields?.querySelector<HTMLElement>('mndw-input, mndw-select, mndw-button')?.focus());
  }

  // What was never set up goes back to its line, and the focus goes with it: the button that had it is hidden now.
  if (!channel.configured) {
    rowOpen = false;
    void tick().then(() => root?.querySelector<HTMLElement>(`[data-testid="${id}-setup"]`)?.focus());
  }
}

// Opens the row and waits until its panel is shown, so that a focus sent into it lands.
const reveal = async (): Promise<void> => {
  rowOpen = true;
  await tick();
  await root?.updateComplete;
};

// `reveal`: the field is the answer to what the person did, so its row opens. Without it a folded row gets no focus.
const focusIn = async (testId: string, opens = false): Promise<void> => {
  if (opens) {
    await reveal();
  } else {
    await tick();
  }

  if (rowOpen) {
    fields?.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus();
  }
};

async function setUp(): Promise<void> {
  await reveal();
  fields?.querySelector<HTMLElement>('mndw-input, mndw-select')?.focus();
}

async function test(): Promise<void> {
  if (!canTest || !free) {
    return;
  }

  working = 'test';
  testResult = null;

  try {
    const reply = await onTest();

    if (!reply.ok) {
      testResult = {ok: false, text: failureText(reply.failure, i18n, 'request')};
    } else if (reply.value.ok) {
      testResult = {ok: true, text: i18n.t('test.sent')};
    } else {
      testResult = {ok: false, text: sendReasonText(reply.value.code, reply.value.http, i18n)};
    }
  } catch {
    testResult = {ok: false, text: i18n.t('error.service')};
  }

  working = null;
}

async function findChat(): Promise<void> {
  if (!canFind || !free) {
    return;
  }

  working = 'chats';
  chats = null;
  chatsProblem = null;

  const token = (typed.token ?? '') === '' ? undefined : typed.token;

  try {
    const reply = await onFindChats({...(token === undefined ? {} : {token}), api: trimmed('api'),
      proxy: trimmed('proxy')});

    if (!reply.ok) {
      chatsProblem = reply.failure.code !== null && reply.failure.field !== null
        ? fieldReasonText(id, reply.failure.code, i18n)
        : failureText(reply.failure, i18n, 'request');
    } else if (reply.value.ok) {
      chats = reply.value.chats;
    } else {
      // The device failed to ask, which is not a message that could not be sent.
      chatsProblem = reply.value.code === 'internal'
        ? i18n.t('chats.failed')
        : sendReasonText(reply.value.code, reply.value.http, i18n);
    }
  } catch {
    chatsProblem = i18n.t('error.service');
  }

  working = null;
}

async function useChat(chat: Chat): Promise<void> {
  values = {...values, chat: chat.id};
  chats = null;
  touched('chat');
  await focusIn(`${id}-chat`);
}

async function discard(): Promise<void> {
  if (!free) {
    return;
  }

  working = 'discard';
  await onDiscard();
  working = null;
}

// Asks, and then takes everything of the channel away in one request. A refusal of the dialog changes nothing and gives
// the focus back. Afterwards the row shows "Set up" and is folded; what was typed is gone with the rest.
async function removeSettings(): Promise<void> {
  if (!removable || !free || asking) {
    return;
  }

  const name = i18n.t(`channel.${id}`);
  const advice = id === 'telegram' ? ` ${i18n.t('reset.revoke')}` : '';

  asking = true;

  const confirmed = await overlay.confirm({
    title: i18n.t('reset.title', {channel: name}),
    message: `${i18n.t('reset.message')}${advice}`,
    confirmLabel: i18n.t('action.reset'),
    danger: true,
  });

  asking = false;

  if (!confirmed) {
    await focusIn(`${id}-reset`);

    return;
  }

  working = 'reset';
  resetProblem = null;

  let reply: Reply<ChannelState> | null = null;

  try {
    reply = await onReset();
  } catch {
    reply = null;
  }

  working = null;

  if (reply?.ok !== true) {
    resetProblem = removalFailure(reply);
    await focusIn(`${id}-reset`);

    return;
  }

  adopt(reply.value);
  touched();
  chats = null;
  chatsProblem = null;
  switchProblem = null;
  rowOpen = false;
  await tick();
  root?.querySelector<HTMLElement>(`[data-testid="${id}-setup"]`)?.focus();
}

const removalFailure = (reply: Reply<ChannelState> | null): string => {
  const lead = i18n.t('reset.failed');

  if (reply === null) {
    return `${lead} ${i18n.t('error.service')}`;
  }

  return `${lead} ${reply.ok ? '' : failureText(reply.failure, i18n, 'request')}`.trim();
};

const chatKind = (type: string): string => {
  return ['private', 'group', 'supergroup', 'channel'].includes(type) ? i18n.t(`chats.type.${type}`) : type;
};
</script>

<mndw-accordion-item
  heading-level={2}
  open={rowOpen}
  onmndwaccordiontoggle={(event: CustomEvent<{open: boolean}>) => {
    rowOpen = event.detail.open;
  }}
  data-testid={`channel-${id}`}
  bind:this={root}
>
  <span slot="title">{i18n.t(`channel.${id}`)}</span>
  {#if badge !== null || channel.configured || !rowOpen}
    <span
      slot="actions"
      class="row-actions"
    >
      {#if badge !== null}
        <span
          class={['mndw-badge', 'badge', badge === 'waiting' ? 'mndw-badge--warning' : 'mndw-badge--danger']}
          data-testid={`${id}-status`}
          data-status={badge}
        >{i18n.t(`channel.status.${badge}`)}</span>
      {/if}
      {#if channel.configured}
        <mndw-switch
          data-testid={`${id}-enabled`}
          aria-label={i18n.t(`channel.${id}`)}
          checked={switchedOn}
          disabled={waiting && working !== 'switch'}
          aria-busy={waiting && working === 'switch' ? 'true' : 'false'}
          onchange={(event: Event) => void flip(event)}
        ></mndw-switch>
      {:else if !rowOpen}
        <mndw-button
          size="sm"
          variant="primary"
          data-testid={`${id}-setup`}
          onclick={() => void setUp()}
        >{i18n.t('action.set-up')}</mndw-button>
      {/if}
    </span>
  {/if}
  {#if line !== null}
    <p
      slot="status"
      class={['line', line.kind !== 'unsaved' && 'problem']}
      role={line.kind === 'switch' ? 'alert' : undefined}
      data-testid={`${id}-line`}
      data-line={line.kind}
    >
      {line.text}
    </p>
  {/if}

  <div
    id={`${id}-fields`}
    class="fields"
    data-testid={`${id}-fields`}
    bind:this={fields}
  >
    <p class="hint">{i18n.t(`channel.${id}.about`)}</p>

    {#each def.fields as field (field.name)}
      {#if field.secret === true}
        {@render secretField(field)}
      {:else if field.select !== undefined}
        <mndw-field
          class="field"
          label={fieldLabel(field)}
          error={problems[field.name] ?? ''}
        >
          <mndw-select
            class="narrow"
            data-testid={`${id}-${field.name}`}
            value={values[field.name] ?? ''}
            disabled={waiting && saving}
            onchange={(event: Event) => {
              // The save in flight takes its answer's values: a choice made now would be thrown away.
              if (saving) {
                (event.currentTarget as MndwSelect).value = values[field.name] ?? '';

                return;
              }

              values = {...values, [field.name]: (event.currentTarget as MndwSelect).value};
              touched(field.name);
            }}
          >
            {#each field.select as option (option)}
              <mndw-option value={option}>{i18n.t(`${field.name}.${option}`)}</mndw-option>
            {/each}
          </mndw-select>
        </mndw-field>
      {:else}
        <mndw-field
          class="field"
          label={fieldLabel(field)}
          hint={fieldHint(field)}
          error={problems[field.name] ?? (marked && missing.includes(field.name) ? i18n.t('field-error.required') : '')}
        >
          <mndw-input
            data-testid={`${id}-${field.name}`}
            autocomplete="off"
            placeholder={field.placeholder ?? ''}
            value={values[field.name] ?? ''}
            readonly={saving}
            disabled={waiting && saving}
            oninput={(event: Event) => {
              values = {...values, [field.name]: valueOf(event)};
              touched(field.name);
            }}
          ></mndw-input>
        </mndw-field>
        {#if id === 'telegram' && field.name === 'chat'}
          {@render chatSearch()}
        {/if}
      {/if}
    {/each}

    {#if formProblem !== null}
      <p
        class="problem"
        role="alert"
        data-testid={`${id}-form-problem`}
      >
        {formProblem}
      </p>
    {/if}

    <div class="actions">
      <mndw-button
        variant="primary"
        data-testid={`${id}-save`}
        disabled={!canSave || waiting}
        onclick={() => press('save')}
      >{i18n.t('action.save')}</mndw-button>
      <mndw-button
        variant="secondary"
        data-testid={`${id}-cancel`}
        disabled={!dirty || waiting}
        onclick={() => press('cancel')}
      >{i18n.t('action.cancel')}</mndw-button>
      <mndw-button
        variant="secondary"
        data-testid={`${id}-test`}
        disabled={!canTest || waiting}
        onclick={() => press('test')}
      >{i18n.t('action.test')}</mndw-button>
      {#if waiting && working === 'save'}
        <span class="hint">{i18n.t('save.saving')}</span>
      {:else if waiting && working === 'test'}
        <span
          class="hint"
          data-testid={`${id}-testing`}
        >{i18n.t('test.sending')}</span>
      {:else if justSaved && !dirty}
        <span
          class="hint"
          role="status"
          tabindex="-1"
          data-testid={`${id}-saved`}
        >{i18n.t('save.saved')}</span>
      {:else if dirty && needsAll && missing.length > 0}
        <span class="hint">{i18n.t(channel.configured ? 'save.missing' : 'save.incomplete')}</span>
      {:else if dirty && channel.configured}
        <span class="hint">{i18n.t('save.unsaved')}</span>
      {/if}
    </div>

    {#if testResult !== null}
      <mndw-status-notice
        tone={testResult.ok ? 'info' : 'error'}
        data-testid={`${id}-test-result`}
      >{testResult.text}</mndw-status-notice>
    {/if}

    <dl
      class="state"
      data-testid={`${id}-state`}
    >
      <div>
        <dt>{i18n.t('state.last-ok')}</dt>
        <dd data-testid={`${id}-last-ok`}>
          {channel.lastOk === null ? i18n.t('state.never') : formatMoment(channel.lastOk, i18n)}
        </dd>
      </div>
      <div>
        <dt>{i18n.t('state.last-error')}</dt>
        <dd data-testid={`${id}-last-error`}>
          {#if channel.lastError === null || lastErrorText === null}
            {i18n.t('state.none')}
          {:else}
            {lastErrorText}
            <span class="when">{formatMoment(channel.lastError.at, i18n)}</span>
          {/if}
        </dd>
      </div>
    </dl>

    {#if channel.waiting > 0}
      <div
        class="waiting"
        data-testid={`${id}-waiting`}
      >
        <p>
          <strong>{i18n.t('state.waiting', {count: channel.waiting})}</strong>
          {#if channel.oldest !== null}
            {i18n.t('state.oldest', {age: formatSpan(now - channel.oldest, i18n)})}
          {/if}
          {#if channel.stopped !== null}
            {i18n.t('state.stopped')}
          {:else if nextTry !== null && nextTry > 0}
            {i18n.t('state.next-try', {age: formatSpan(nextTry, i18n)})}
          {/if}
        </p>
        <mndw-button
          size="sm"
          variant="secondary"
          data-testid={`${id}-discard`}
          disabled={waiting}
          onclick={() => void discard()}
        >{i18n.t('action.discard')}</mndw-button>
      </div>
    {/if}

    {#if removable}
      <div class="remove">
        <mndw-button
          size="sm"
          variant="danger"
          data-testid={`${id}-reset`}
          disabled={waiting}
          onclick={() => press('remove')}
        >{i18n.t('action.reset')}</mndw-button>
        {#if resetProblem !== null}
          <p
            class="problem"
            role="alert"
            data-testid={`${id}-reset-problem`}
          >
            {resetProblem}
          </p>
        {/if}
      </div>
    {/if}
  </div>
</mndw-accordion-item>

{#snippet removeButton(field: FieldDef)}
  <mndw-button
    size="sm"
    variant="secondary"
    data-testid={`${id}-${field.name}-remove`}
    aria-label={i18n.t('action.remove-named', {field: fieldLabel(field)})}
    disabled={waiting}
    onclick={() => {
      if (saving) {
        return;
      }

      removing = {...removing, [field.name]: true};
      typed = {...typed, [field.name]: ''};
      changing = {...changing, [field.name]: false};
      touched(field.name);
      void focusIn(`${id}-${field.name}-removing`);
    }}
  >{i18n.t('action.remove')}</mndw-button>
{/snippet}

{#snippet secretField(field: FieldDef)}
  {#if removing[field.name] === true}
    <!-- The row takes the focus when Remove is pressed, so the sentence is read and the focus is not lost. -->
    <div
      class="secret removed"
      tabindex="-1"
      data-testid={`${id}-${field.name}-removing`}
    >
      <span class="label">{fieldLabel(field)}</span>
      <p class="hint">{i18n.t('secret.removing')}</p>
    </div>
  {:else if secretShown(field)}
    <mndw-field
      class="field"
      label={fieldLabel(field)}
      hint={mustRepeat && channel.secrets[field.name] === true ? i18n.t('secret.again') : fieldHint(field)}
      error={problems[field.name]
      ?? (marked && !mustRepeat && missing.includes(field.name) ? i18n.t('field-error.required') : '')}
    >
      <mndw-input
        data-testid={`${id}-${field.name}`}
        type="password"
        autocomplete="new-password"
        placeholder={field.placeholder ?? ''}
        value={typed[field.name] ?? ''}
        readonly={saving}
        disabled={waiting && saving}
        oninput={(event: Event) => {
          typed = {...typed, [field.name]: valueOf(event)};
          touched(field.name);
        }}
      ></mndw-input>
    </mndw-field>
    {#if channel.secrets[field.name] === true && field.optional === true}
      <div class="secret-actions">{@render removeButton(field)}</div>
    {/if}
  {:else}
    <div
      class="secret"
      data-testid={`${id}-${field.name}-set`}
    >
      <span class="label">{fieldLabel(field)}</span>
      <span class="mndw-badge mndw-badge--success">{i18n.t('secret.set')}</span>
      <mndw-button
        size="sm"
        variant="secondary"
        data-testid={`${id}-${field.name}-change`}
        disabled={waiting}
        onclick={() => {
          if (saving) {
            return;
          }

          changing = {...changing, [field.name]: true};
          touched();
          void focusIn(`${id}-${field.name}`);
        }}
      >{i18n.t('action.change')}</mndw-button>
      {#if field.optional === true}
        {@render removeButton(field)}
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet chatSearch()}
  <div class="chats">
    <mndw-button
      size="sm"
      variant="secondary"
      data-testid="telegram-find-chat"
      disabled={!canFind || waiting}
      onclick={() => press('find')}
    >{i18n.t('action.find-chat')}</mndw-button>
    {#if waiting && working === 'chats'}
      <span
        class="hint"
        data-testid="telegram-searching"
      >{i18n.t('chats.searching')}</span>
    {:else if (typed.token ?? '') === '' && channel.secrets.token !== true}
      <span class="hint">{i18n.t('chats.need-token')}</span>
    {/if}
  </div>
  {#if chatsProblem !== null}
    <p
      class="problem"
      role="alert"
      data-testid="telegram-chats-problem"
    >
      {chatsProblem}
    </p>
  {/if}
  {#if chats !== null}
    <div
      class="found"
      data-testid="telegram-chats"
    >
      {#if chats.length === 0}
        <p
          class="hint"
          data-testid="telegram-chats-empty"
        >
          {i18n.t('chats.empty')}
        </p>
      {:else}
        <p class="label">{i18n.t('chats.title')}</p>
        <ul>
          {#each chats as chat (chat.id)}
            <li>
              <span class="chat-name">
                <strong>{chat.title === '' ? chat.id : chat.title}</strong>
                <span class="hint">{chatKind(chat.type)}, {chat.id}</span>
              </span>
              <mndw-button
                size="sm"
                variant="secondary"
                data-testid={`telegram-use-${chat.id}`}
                onclick={() => void useChat(chat)}
              >{i18n.t('action.use-chat')}</mndw-button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
{/snippet}

<style>
p,
dl,
dd,
ul {
  margin: 0;
}

.row-actions {
  display: inline-flex;
  gap: var(--mndw-space-2);
  align-items: center;
}

/* On a touch screen the tap areas of neighbors keep a gap of --mndw-space-2: the title button, the switch and the
   next row are 44 px high or wide, and the tap area of a switch is larger than the switch. A mouse keeps the density. */
@media (pointer: coarse) {
  mndw-accordion-item {
    padding-block: var(--mndw-space-1);
  }

  .row-actions {
    padding-inline-start: var(--mndw-space-2);
  }
}

.badge {
  white-space: nowrap;
}

.line {
  overflow-wrap: anywhere;
}

.fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  padding-block: var(--mndw-space-2);
}

.field {
  max-width: 40rem;
}

.narrow {
  max-width: 14rem;
}

.secret {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
}

.removed {
  padding: var(--mndw-space-2);
  border-radius: var(--mndw-radius-md);
}

.removed p {
  flex-basis: 100%;
  margin: 0;
}

.secret-actions {
  display: flex;
  margin-top: calc(var(--mndw-space-2) * -1);
}

.label {
  color: var(--mndw-text);
  font-weight: var(--mndw-weight-semibold);
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}

.actions,
.chats {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-3);
  align-items: center;
}

.remove {
  display: grid;
  gap: var(--mndw-space-2);
  justify-items: start;
}

.found {
  display: grid;
  gap: var(--mndw-space-2);
  max-width: 40rem;
}

.found ul {
  display: grid;
  gap: var(--mndw-space-2);
  padding: 0;
  list-style: none;
}

.found li {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
  justify-content: space-between;
}

.chat-name {
  display: grid;
  min-width: 0;
  overflow-wrap: anywhere;
}

.state {
  display: grid;
  gap: var(--mndw-space-2);
  padding-top: var(--mndw-space-3);
  border-top: var(--mndw-border-w) solid var(--mndw-border);
}

.state div {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-1) var(--mndw-space-3);
}

dt {
  flex: 0 1 11rem;
  color: var(--mndw-text-muted);
}

.waiting strong {
  display: block;
}

.when {
  display: block;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.waiting {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2) var(--mndw-space-3);
  align-items: center;
  justify-content: space-between;
}
</style>
