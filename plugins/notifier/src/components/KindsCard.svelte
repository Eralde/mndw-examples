<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwSelect, MndwSwitch} from '@mndw/ui';
import {
  KIND_IDS,
  type KindId,
  type Kinds,
  type KindsChange,
  NOTICE_LEVELS,
  type NoticeLevel,
  type NoticePlugin,
} from '../model/api';
import SavedMark from './SavedMark.svelte';

interface Props {
  kinds: Kinds;
  /** The plugins that have written a message, each with the switch for its messages. */
  plugins: NoticePlugin[];
  /** A channel is set up: with nothing to tell about, such a person gets no message, and is told so. */
  channelSetUp: boolean;
  i18n: Translator;
  /** Sends one change; false when the device did not take it. */
  onChange: (change: KindsChange) => Promise<boolean>;
}

let {kinds: saved, plugins: savedPlugins, channelSetUp, i18n, onChange}: Props = $props();

// What the page holds is a proxy, which cannot be cloned as it is.
const copy = <T>(value: T): T => structuredClone($state.snapshot(value)) as T;

// The kinds that have a line of explanation under them. The one of storage names the place it watches.
const HINTS: readonly KindId[] = [
  'restart',
  'connection',
  'extenders',
  'storage',
  'plugin-failed',
  'notices',
  'clients',
];
const STORAGE_PATH = '/opt';

// A switch answers at once: what is chosen shows before the device has said anything, and goes back when the device
// does not take it. A change is only what the switch changed, so two switches pressed one after the other never undo
// each other.
// svelte-ignore state_referenced_locally
let kinds = $state<Kinds>(copy(saved));
// svelte-ignore state_referenced_locally
let plugins = $state<NoticePlugin[]>(copy(savedPlugins));
let pending = 0;
let refused = false;

// `failed` is the error line; the mark "Saved" and the error are never shown together.
let failed = $state(false);
let mark: SavedMark | undefined;

// What the device holds is taken in again whenever no change of the card's own is on its way.
$effect(() => {
  const heldKinds = saved;
  const heldPlugins = savedPlugins;

  if (pending === 0) {
    kinds = copy(heldKinds);
    plugins = copy(heldPlugins);
  }
});

const nothingOn = $derived(KIND_IDS.every((id) => !kinds[id].on));

async function send(change: KindsChange): Promise<void> {
  pending += 1;
  mark?.begin();

  if (!(await onChange(change))) {
    refused = true;
  }

  pending -= 1;

  // Only the last answer of a run of changes is shown, and it says no when any of them was refused: the card then
  // shows what the device holds, which has the changes that were taken.
  if (pending > 0) {
    return;
  }

  mark?.end(!refused);

  if (refused) {
    kinds = copy(saved);
    plugins = copy(savedPlugins);
  }

  refused = false;
}

function switchKind(id: KindId, event: Event): void {
  const on = (event.currentTarget as MndwSwitch).checked;

  kinds[id].on = on;
  void send({[id]: {on}});
}

function chooseLevel(event: Event): void {
  const level = (event.currentTarget as MndwSelect).value as NoticeLevel;

  if (!NOTICE_LEVELS.includes(level)) {
    return;
  }

  kinds.notices.level = level;
  void send({notices: {level}});
}

function switchRandom(event: Event): void {
  const random = (event.currentTarget as MndwSwitch).checked;

  kinds.clients.random = random;
  void send({clients: {random}});
}

function switchPlugin(id: string, event: Event): void {
  const on = (event.currentTarget as MndwSwitch).checked;
  const plugin = plugins.find((item) => item.id === id);

  if (plugin !== undefined) {
    plugin.on = on;
  }

  void send({notices: {plugins: {[id]: on}}});
}
</script>

<section
  class="card"
  aria-labelledby="kinds-title"
  data-testid="kinds-card"
>
  <div class="head">
    <h2
      id="kinds-title"
      class="mndw-type-heading-3"
    >
      {i18n.t('kinds.title')}
    </h2>
    <SavedMark
      bind:this={mark}
      bind:failed
      prefix="kinds"
      {i18n}
    />
  </div>

  <p class="hint">{i18n.t('kinds.about')}</p>

  {#if nothingOn && channelSetUp}
    <mndw-status-notice
      tone="info"
      data-testid="kinds-none"
    >{i18n.t('kinds.none')}</mndw-status-notice>
  {/if}

  <ul class="kinds">
    {#each KIND_IDS as id (id)}
      <li
        class="kind"
        data-testid={`kind-${id}`}
      >
        <mndw-switch
          class={HINTS.includes(id) ? 'has-hint' : null}
          data-testid={`kind-${id}-switch`}
          aria-describedby={HINTS.includes(id) ? `kind-${id}-hint` : null}
          checked={kinds[id].on}
          onchange={(event: Event) => switchKind(id, event)}
        >{i18n.t(`kind.${id}`)}</mndw-switch>
        {#if HINTS.includes(id)}
          <p
            id={`kind-${id}-hint`}
            class="hint under-switch"
          >
            {i18n.t(`kind.${id}-hint`, {path: STORAGE_PATH})}
          </p>
        {/if}

        {#if id === 'notices'}
          <fieldset
            class="mndw-subfields"
            aria-label={i18n.t('kind.notices')}
          >
            <mndw-field
              class="level"
              label={i18n.t('kind.notices-level')}
            >
              <mndw-select
                data-testid="kind-notices-level"
                value={kinds.notices.level}
                disabled={!kinds.notices.on}
                onchange={chooseLevel}
              >
                {#each NOTICE_LEVELS as level (level)}
                  <mndw-option value={level}>{i18n.t(`kind.notices-level.${level}`)}</mndw-option>
                {/each}
              </mndw-select>
            </mndw-field>

            {#if plugins.length > 0}
              <div
                class="plugins"
                role="group"
                aria-label={i18n.t('kind.notices-plugins')}
                data-testid="kind-notices-plugins"
              >
                <span class="caption">{i18n.t('kind.notices-plugins')}</span>
                {#each plugins as plugin (plugin.id)}
                  <mndw-switch
                    data-testid={`kind-plugin-${plugin.id}`}
                    checked={plugin.on}
                    disabled={!kinds.notices.on}
                    onchange={(event: Event) => switchPlugin(plugin.id, event)}
                  >{plugin.label}</mndw-switch>
                {/each}
              </div>
            {/if}
          </fieldset>
        {/if}

        {#if id === 'clients'}
          <fieldset
            class="mndw-subfields"
            aria-label={i18n.t('kind.clients')}
          >
            <div class="pair">
              <mndw-switch
                class="has-hint"
                data-testid="kind-clients-random"
                aria-describedby="kind-clients-random-hint"
                checked={kinds.clients.random}
                disabled={!kinds.clients.on}
                onchange={switchRandom}
              >{i18n.t('kind.clients-random')}</mndw-switch>
              <p
                id="kind-clients-random-hint"
                class="hint under-switch"
              >
                {i18n.t('kind.clients-random-hint')}
              </p>
            </div>
          </fieldset>
        {/if}
      </li>
    {/each}
  </ul>

  {#if failed}
    <p
      class="problem"
      role="alert"
      data-testid="kinds-failed"
    >
      {i18n.t('kinds.failed')}
    </p>
  {/if}
</section>

<style>
.card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  padding: var(--mndw-space-4);
  border: var(--mndw-border-w) solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  background: var(--mndw-surface-raised);
  box-shadow: var(--mndw-shadow-1);
}

h2,
p,
ul {
  margin: 0;
}

.head {
  display: flex;
  gap: var(--mndw-space-2);
  align-items: center;
  justify-content: space-between;
}

.kinds {
  display: grid;
  gap: var(--mndw-space-5);
  margin-block-start: var(--mndw-space-2);
  padding: 0;
  list-style: none;
}

.kind {
  /* Where the text of a switch starts: the width of the switch and the gap that mndw-switch leaves between the switch
     and its text (--mndw-space-2). The hint and the line of the group under the switch start here. */
  --text-start: calc(var(--mndw-switch-w) + var(--mndw-space-2));

  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-1);
  min-width: 0;
}

.kind > .mndw-subfields {
  margin-block-start: var(--mndw-space-2);
  margin-inline-start: var(--text-start);
}

/* A switch and its hint, where the group around them has a wider gap. */
.pair {
  display: grid;
  gap: var(--mndw-space-1);
}

/* On a touch screen the tap area of a switch is larger than the switch; stacked switches get rows of that height (zero
   with a mouse), so the tap areas of two neighbors never overlap. The gap between them comes from the space around
   the rows. */
mndw-switch {
  min-height: var(--mndw-target-min);
}

/* A switch with a hint needs no such height: the hint makes the room, and the tap area reaches over it (a hint cannot
   be pressed). Upward the tap area reaches into the gap between the kinds, which is wide enough to leave 8 px to the
   tap area of the switch above (also with a wider switch). */
mndw-switch.has-hint {
  min-height: 0;
}

/* The hint starts where the text of its switch starts. The offset was measured in a browser, with a mouse and on a
   touch screen, with the switch of the kit and with a wider one, at several widths and with a label that wraps. */
.under-switch {
  margin-inline-start: var(--text-start);
}

/* On a narrow screen the text comes first and the switch stands at the end of the row, as on a phone's own settings.
   This relies on how the kit draws mndw-switch (checked with the kit of 0.9): a flex row with the track before the label
   and a gap between them. `row-reverse` turns that around, and the row is the tap area, so the whole row can be pressed.
   The window decides, not the card, so that every form of mndw changes at the same width. */
@media (max-width: 30rem) {
  .kind {
    /* The room of the switch at the end of the row. A hint ends before it, so no text stands under a switch. */
    --switch-room: calc(var(--mndw-switch-w) + var(--mndw-space-2));
  }

  /* The group starts at the left edge of the text, which is now the left edge of the row. */
  .kind > .mndw-subfields {
    margin-inline-start: 0;
  }

  mndw-switch {
    display: flex;
    flex-direction: row-reverse;
    justify-content: space-between;

    /* The switch stands level with the first line of its text, also when the text takes more lines. */
    align-items: flex-start;
    overflow-wrap: anywhere;
  }

  /* The middle of the first line and the middle of the switch are the same point: whichever of the two is lower gets
     the difference as room above it. */
  mndw-switch::part(label) {
    display: block;
    padding-block-start: max(0px, calc((var(--mndw-switch-h) - 1lh) / 2));
  }

  mndw-switch::part(track) {
    margin-block-start: max(0px, calc((1lh - var(--mndw-switch-h)) / 2));
  }

  /* The row keeps its height for a finger; the switch is centered in it (a mouse needs no such room). */
  mndw-switch:not(.has-hint) {
    box-sizing: border-box;
    padding-block: max(0px, calc((var(--mndw-target-min) - var(--mndw-switch-h)) / 2));
  }

  .under-switch {
    margin-inline: 0 var(--switch-room);
    overflow-wrap: anywhere;
  }

  /* A column that may be narrower than the longest word, so a long word at a large text size breaks inside the card. */
  .pair,
  .plugins {
    grid-template-columns: minmax(0, 1fr);
  }
}

.level {
  max-width: 20rem;
}

.plugins {
  display: grid;
  gap: var(--mndw-space-2);
}

.caption,
.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}
</style>
