<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwSelect, MndwSwitch} from '@mndw/ui';
import type {Language} from '../model/api';

interface Props {
  language: Language;
  restartNotice: boolean;
  i18n: Translator;
  /** Saves both values; false when the device did not take them. */
  onSave: (general: {language: Language; restartNotice: boolean}) => Promise<boolean>;
}

let {language: saved, restartNotice: savedNotice, i18n, onSave}: Props = $props();

// A device answers in a few milliseconds, so the card does not wait for it: what is chosen shows at once, and a change
// made while an earlier one is on its way goes after it, with both values in it.
const SLOW_MS = 400;

// svelte-ignore state_referenced_locally
let language = $state<Language>(saved);
// svelte-ignore state_referenced_locally
let restartNotice = $state(savedNotice);
// The mark "Saved" in the heading is shown for `SHOWN_MS` after the last answer. `failed` is the error line, and the
// two are never shown together.
const SHOWN_MS = 3000;
let marked = $state(false);
// What a screen reader has to read: it is emptied when a change is sent, and set again by its answer.
let heard = $state(false);
let failed = $state(false);
let sending = false;
let again = false;
let slowTimer: ReturnType<typeof setTimeout> | undefined;
let shownTimer: ReturnType<typeof setTimeout> | undefined;

// The timers end with the page.
$effect(() => () => {
  clearTimeout(slowTimer);
  clearTimeout(shownTimer);
});

// What the device holds is taken in again whenever nothing of the card's own is on its way.
$effect(() => {
  const held = {language: saved, restartNotice: savedNotice};

  if (!sending) {
    language = held.language;
    restartNotice = held.restartNotice;
  }
});

async function save(): Promise<void> {
  if (sending) {
    again = true;

    return;
  }

  sending = true;

  // The answer to the change before is not shown for the new one: its mark waits out its time, and a new answer starts
  // the time again. If the device takes long, the mark and the error go until the answer comes.
  clearTimeout(shownTimer);
  heard = false;
  slowTimer = setTimeout(() => {
    marked = false;
    failed = false;
  }, SLOW_MS);

  let ok = true;

  do {
    again = false;
    ok = await onSave({language, restartNotice});
  } while (again);

  clearTimeout(slowTimer);
  sending = false;
  failed = !ok;
  marked = ok;
  heard = ok;

  if (ok) {
    shownTimer = setTimeout(() => {
      marked = false;
      heard = false;
    }, SHOWN_MS);
  } else {
    // The device did not take it: the card shows what the device holds.
    language = saved;
    restartNotice = savedNotice;
  }
}
</script>

<section
  class="card"
  aria-labelledby="general-title"
  data-testid="general-card"
>
  <div class="head">
    <h2
      id="general-title"
      class="mndw-type-heading-3"
    >
      {i18n.t('general.title')}
    </h2>
    <!-- The mark keeps its place whether it is shown or not, so nothing in the card moves when it comes and goes. -->
    <span
      class="mark"
      aria-hidden="true"
      data-testid="general-saved-mark"
      data-shown={marked}
    >
      <mndw-icon
        name="check"
        size="sm"
      ></mndw-icon>
      {i18n.t('general.saved')}
    </span>
    <!-- What a screen reader hears: the element stays, and only its text changes. It is empty while the device is
         asked, so each answer is a change of the text and is read once. -->
    <span
      class="sr-only"
      role="status"
      data-testid="general-saved"
    >{heard ? i18n.t('general.saved') : ''}</span>
  </div>

  <mndw-field
    class="field"
    label={i18n.t('general.language')}
  >
    <mndw-select
      data-testid="general-language"
      value={language}
      onchange={(event: Event) => {
        language = (event.currentTarget as MndwSelect).value === 'ru' ? 'ru' : 'en';
        void save();
      }}
    >
      <mndw-option value="en">{i18n.t('general.language.en')}</mndw-option>
      <mndw-option value="ru">{i18n.t('general.language.ru')}</mndw-option>
    </mndw-select>
  </mndw-field>

  <mndw-switch
    data-testid="general-restart"
    checked={restartNotice}
    onchange={(event: Event) => {
      restartNotice = (event.currentTarget as MndwSwitch).checked;
      void save();
    }}
  >{i18n.t('general.restart')}</mndw-switch>
  <p class="hint">{i18n.t('general.restart-hint')}</p>

  {#if failed}
    <p
      class="problem"
      role="alert"
      data-testid="general-failed"
    >
      {i18n.t('general.failed')}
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
p {
  margin: 0;
}

.head {
  display: flex;
  gap: var(--mndw-space-2);
  align-items: center;
  justify-content: space-between;
}

.mark {
  display: inline-flex;
  flex: none;
  gap: var(--mndw-space-1);
  align-items: center;
  color: var(--mndw-success);
  font: var(--mndw-type-caption);
  font-weight: var(--mndw-weight-semibold);
  white-space: nowrap;
  opacity: 0;
  transition: opacity 0.25s ease;
}

.mark[data-shown='true'] {
  opacity: 1;
}

@media (prefers-reduced-motion: reduce) {
  .mark {
    transition: none;
  }
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.field {
  max-width: 20rem;
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}
</style>
