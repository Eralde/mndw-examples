<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {Diagnostics} from '../model/api';
import {formatSpan} from '../model/format';

interface Props {
  /** What the device reports; null while it has not answered. */
  diagnostics: Diagnostics | null;
  failed: boolean;
  i18n: Translator;
  onRefresh: () => void;
}

let {diagnostics, failed, i18n, onRefresh}: Props = $props();

// The limits the backend keeps to, named in the text so the page does not hide them.
const LIMITS = {queue: 50, hours: 24, perHour: 20, summary: 5};

const COUNTERS = [
  'sent',
  'failed',
  'dropped',
  'expired',
  'lost',
  'summaries',
  'tests',
  'events',
  'unknown',
  'repeats',
] as const;

// How the reading of the event bus stands; a state the page has no words for is shown as it is.
const BUS_STATES = ['ok', 'starting', 'no-service', 'not-permitted', 'closed'];
const busText = (state: string): string => BUS_STATES.includes(state) ? i18n.t(`diag.bus.${state}`) : state;

const count = (name: string): number => diagnostics?.counters[name] ?? 0;
const waiting = $derived(['telegram', 'ntfy', 'webhook'].reduce((sum, name) => sum + count(`waiting_${name}`), 0));
</script>

<mndw-accordion
  bordered
  data-testid="diagnostics-card"
>
  <mndw-accordion-item
    heading-level="2"
    data-testid="diagnostics-item"
  >
    <span slot="title">{i18n.t('diag.title')}</span>
    <span slot="actions">
      <mndw-button
        size="sm"
        variant="secondary"
        data-testid="diagnostics-refresh"
        onclick={onRefresh}
      >{i18n.t('action.refresh')}</mndw-button>
    </span>

    <div class="body">
      <p class="hint">{i18n.t('diag.hint')}</p>

      {#if failed}
        <p
          class="problem"
          role="alert"
          data-testid="diagnostics-failed"
        >
          {i18n.t('diag.failed-load')}
        </p>
      {:else if diagnostics !== null}
        <dl data-testid="diagnostics-list">
          <div>
            <dt>{i18n.t('diag.wget')}</dt>
            <dd data-testid="diag-wget">{diagnostics.wget === 'none' ? i18n.t('diag.wget-none') : diagnostics.wget}</dd>
          </div>
          <div>
            <dt>{i18n.t('diag.memory')}</dt>
            <dd data-testid="diag-memory">
              {
                diagnostics.counters.rssKb === null || diagnostics.counters.rssKb === undefined
                ? '—'
                : i18n.formatBytes(diagnostics.counters.rssKb * 1024)
              }
            </dd>
          </div>
          <div>
            <dt>{i18n.t('diag.uptime')}</dt>
            <dd>{formatSpan(count('uptimeSeconds'), i18n)}</dd>
          </div>
          <div>
            <dt>{i18n.t('diag.bus')}</dt>
            <dd data-testid="diag-bus">{busText(diagnostics.bus)}</dd>
          </div>
          <div>
            <dt>{i18n.t('diag.waiting')}</dt>
            <dd data-testid="diag-waiting">{i18n.formatNumber(waiting)}</dd>
          </div>
          {#each COUNTERS as name (name)}
            <div>
              <dt>{i18n.t(`diag.${name}`)}</dt>
              <dd data-testid={`diag-${name}`}>{i18n.formatNumber(count(name))}</dd>
            </div>
          {/each}
        </dl>
        <p class="hint">{i18n.t('diag.limits', LIMITS)}</p>
      {/if}
    </div>
  </mndw-accordion-item>
</mndw-accordion>

<style>
.body {
  display: grid;
  gap: var(--mndw-space-3);
}

p,
dl,
dd {
  margin: 0;
}

dl {
  display: grid;
  gap: var(--mndw-space-2);
}

dl div {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-1) var(--mndw-space-3);
  justify-content: space-between;
}

dt {
  flex: 1 1 12rem;
  color: var(--mndw-text-muted);
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}
</style>
