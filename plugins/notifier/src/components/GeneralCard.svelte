<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwSelect} from '@mndw/ui';
import type {Language} from '../model/api';
import SavedMark from './SavedMark.svelte';

interface Props {
  language: Language;
  i18n: Translator;
  /** Saves the language; false when the device did not take it. */
  onSave: (general: {language: Language}) => Promise<boolean>;
}

let {language: saved, i18n, onSave}: Props = $props();

// A device answers in a few milliseconds, so the card does not wait for it: what is chosen shows at once, and a change
// made while an earlier one is on its way goes after it.
// svelte-ignore state_referenced_locally
let language = $state<Language>(saved);
// `failed` is the error line; the mark "Saved" and the error are never shown together.
let failed = $state(false);
let mark: SavedMark | undefined;
let sending = false;
let again = false;

// What the device holds is taken in again whenever nothing of the card's own is on its way.
$effect(() => {
  const held = saved;

  if (!sending) {
    language = held;
  }
});

async function save(): Promise<void> {
  if (sending) {
    again = true;

    return;
  }

  sending = true;
  mark?.begin();

  let ok = true;

  do {
    again = false;
    ok = await onSave({language});
  } while (again);

  sending = false;
  mark?.end(ok);

  if (!ok) {
    // The device did not take it: the card shows what the device holds.
    language = saved;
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
    <SavedMark
      bind:this={mark}
      bind:failed
      prefix="general"
      {i18n}
    />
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

.field {
  max-width: 20rem;
}

.problem {
  color: var(--mndw-danger);
}
</style>
