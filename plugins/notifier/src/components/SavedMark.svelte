<script lang="ts">
import type {Translator} from '@mndw/sdk';

interface Props {
  /** The first part of the test ids: `<prefix>-saved-mark` and `<prefix>-saved`. */
  prefix: string;
  i18n: Translator;
  /** The error line of the card: true after an answer that was no, never together with the mark. */
  failed?: boolean;
}

let {prefix, i18n, failed = $bindable(false)}: Props = $props();

// The mark "Saved" shows for `SHOWN_MS` after the last answer, and goes while the device takes longer than `SLOW_MS`.
const SLOW_MS = 400;
const SHOWN_MS = 3000;
let marked = $state(false);
// What a screen reader hears: emptied when a change is sent and set again by its answer, so each answer is read once.
let heard = $state(false);
let slowTimer: ReturnType<typeof setTimeout> | undefined;
let shownTimer: ReturnType<typeof setTimeout> | undefined;

// The timers end with the page.
$effect(() => () => {
  clearTimeout(slowTimer);
  clearTimeout(shownTimer);
});

/** A change is on its way: the answer to the one before goes, and the mark and the error with it if this takes long. */
export function begin(): void {
  clearTimeout(shownTimer);
  clearTimeout(slowTimer);
  heard = false;
  slowTimer = setTimeout(() => {
    marked = false;
    failed = false;
  }, SLOW_MS);
}

/** The device has answered: the mark shows for a while, or the error line does. */
export function end(ok: boolean): void {
  clearTimeout(slowTimer);
  failed = !ok;
  marked = ok;
  heard = ok;

  if (ok) {
    shownTimer = setTimeout(() => {
      marked = false;
      heard = false;
    }, SHOWN_MS);
  }
}
</script>

<!-- The mark keeps its place whether it is shown or not, so nothing in the card moves when it comes and goes. -->
<span
  class="mark"
  aria-hidden="true"
  data-testid={`${prefix}-saved-mark`}
  data-shown={marked}
>
  <mndw-icon
    name="check"
    size="sm"
  ></mndw-icon>
  {i18n.t('general.saved')}
</span>
<!-- What a screen reader hears: the element stays, and only its text changes. It is empty while the device is asked,
     so each answer is a change of the text and is read once. -->
<span
  class="sr-only"
  role="status"
  data-testid={`${prefix}-saved`}
>{heard ? i18n.t('general.saved') : ''}</span>

<style>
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
</style>
