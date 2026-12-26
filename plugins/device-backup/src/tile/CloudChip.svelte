<script
  lang="ts"
  module
>
export interface CloudChipData {
  state: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
  /** A short phrase: the header row is one line high and clips what does not fit. */
  label: string;
  /** The sentence with the time, shown in a tooltip; `null` when the label already says everything. */
  detail: string | null;
}
</script>

<script lang="ts">
let {chip}: {chip: CloudChipData | null} = $props();
</script>

{#snippet dot(data: CloudChipData)}
  <mndw-status-dot
    state={data.state}
    label={data.label}
    data-testid="tile-cloud"
    data-state={data.state}
  ></mndw-status-dot>
{/snippet}
{#if chip !== null}
  {#if chip.detail !== null}
    <mndw-tooltip
      text={chip.detail}
      placement="bottom"
      data-testid="tile-cloud-tooltip"
    >
      <!-- The tooltip opens on focus, so the keyboard and a tap reach the time. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <span
        class="trigger"
        tabindex="0"
      >{@render dot(chip)}</span>
    </mndw-tooltip>
  {:else}
    {@render dot(chip)}
  {/if}
{/if}

<style>
.trigger:focus-visible {
  outline: var(--mndw-focus-w) solid var(--mndw-focus-ring);
  outline-offset: 2px;
}
</style>
