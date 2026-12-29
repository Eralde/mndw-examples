import type {Translator} from '@mndw/sdk';

/** A moment on the device's clock, as the reader's locale writes a date and a time. */
export function formatMoment(seconds: number, i18n: Translator): string {
  return i18n.formatDate(new Date(seconds * 1000), {dateStyle: 'medium', timeStyle: 'short'});
}

/** A span of seconds as "5m 30s". */
export function formatSpan(seconds: number, i18n: Translator): string {
  return i18n.formatDuration(Math.max(0, Math.round(seconds)), {style: 'short', maxUnits: 2});
}
