<script lang="ts">
import type {Readable} from 'svelte/store';
import type {Translator} from '@mndw/sdk';
import type {HeaderStatus} from '../model/header-status';

interface Props {
  translator: Readable<Translator>;
  /** `null` until the first answer, and while the backend is starting: nothing is drawn then. */
  header: HeaderStatus | null;
  /** The time of the next backup, shown in a tooltip on the "Runs on schedule" chip. */
  nextText: string | null;
}

let {translator, header, nextText}: Props = $props();
</script>

{#if header !== null}
  {#snippet badge(state: HeaderStatus['state'], reason: HeaderStatus['reason'], focusable: boolean)}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <span
      class={[
        'mndw-badge',
        state === 'on' && 'mndw-badge--success',
        state === 'warning' && 'mndw-badge--warning',
        state === 'error' && 'mndw-badge--danger',
      ]}
      role="status"
      tabindex={focusable ? 0 : undefined}
      data-testid="header-status"
      data-state={state}
      data-reason={reason ?? ''}
    >{$translator.t(`status.${state}`)}</span>
  {/snippet}
  <!-- Only "Runs on schedule" has something to say: when the next backup is. Off has nothing planned, Error says why. -->
  {#if header.state === 'on' && nextText !== null}
    <mndw-tooltip
      text={nextText}
      placement="bottom"
      data-testid="header-tooltip"
    >{@render badge(header.state, header.reason, true)}</mndw-tooltip>
  {:else}
    {@render badge(header.state, header.reason, false)}
  {/if}
  {#if header.reason !== null}
    <span
      class="reason"
      data-testid="header-reason"
    >{$translator.t(`status.reason.${header.reason}`)}</span>
  {/if}
{/if}

<style>
/* The badge takes focus only when it carries the tooltip, so the keyboard reaches the next backup's time. */
span[tabindex]:focus-visible {
  outline: var(--mndw-focus-w) solid var(--mndw-focus-ring);
  outline-offset: 2px;
}

.reason {
  margin-inline-start: var(--mndw-space-3);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}
</style>
