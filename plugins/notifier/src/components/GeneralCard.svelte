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
let outcome = $state<'saved' | 'failed' | null>(null);
let sending = false;
let again = false;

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

  // An earlier "Saved" stays until the new answer is slow: it is replaced by the answer, not cleared and set again.
  const timer = setTimeout(() => {
    outcome = null;
  }, SLOW_MS);
  let ok = true;

  do {
    again = false;
    ok = await onSave({language, restartNotice});
  } while (again);

  clearTimeout(timer);
  sending = false;
  outcome = ok ? 'saved' : 'failed';

  if (!ok) {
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
  <h2
    id="general-title"
    class="mndw-type-heading-3"
  >
    {i18n.t('general.title')}
  </h2>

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

  {#if outcome === 'saved'}
    <p
      class="hint"
      role="status"
      data-testid="general-saved"
    >
      {i18n.t('general.saved')}
    </p>
  {:else if outcome === 'failed'}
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
