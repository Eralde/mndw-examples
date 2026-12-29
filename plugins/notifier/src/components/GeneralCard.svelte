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

let {language, restartNotice, i18n, onSave}: Props = $props();

let saving = $state(false);
let outcome = $state<'saved' | 'failed' | null>(null);

async function save(next: {language: Language; restartNotice: boolean}): Promise<void> {
  saving = true;
  outcome = null;
  outcome = await onSave(next) ? 'saved' : 'failed';
  saving = false;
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
      disabled={saving}
      onchange={(event: Event) => {
        const value = (event.currentTarget as MndwSelect).value === 'ru' ? 'ru' : 'en';

        void save({language: value, restartNotice});
      }}
    >
      <mndw-option value="en">{i18n.t('general.language.en')}</mndw-option>
      <mndw-option value="ru">{i18n.t('general.language.ru')}</mndw-option>
    </mndw-select>
  </mndw-field>

  <mndw-switch
    data-testid="general-restart"
    checked={restartNotice}
    disabled={saving}
    onchange={(event: Event) => void save({language, restartNotice: (event.currentTarget as MndwSwitch).checked})}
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
