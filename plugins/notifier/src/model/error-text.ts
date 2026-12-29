import type {Translator} from '@mndw/sdk';
import type {ApiFailure, ChannelId} from './api';

/** The reasons a send can fail, as the backend names them; each has `error.<reason>` in the catalogs. */
export const SEND_REASONS = [
  'no-network',
  'certificate',
  'certificate-time',
  'timeout',
  'rate-limited',
  'server-error',
  'bad-token',
  'chat-not-found',
  'chat-forbidden',
  'webhook-active',
  'denied',
  'not-found',
  'rejected',
  'redirected',
  'no-wget',
  'not-configured',
  'bot-busy',
  'internal',
] as const;

/** The reasons a saved value is refused, each with `field-error.<reason>` in the catalogs. */
export const FIELD_REASONS = [
  'invalid-address',
  'invalid-proxy',
  'invalid-chat',
  'invalid-label',
  'invalid-priority',
  'invalid-topic',
  'invalid-url',
  'invalid-header',
  'required',
  'secret-required',
] as const;

/** The reasons whose wording depends on the channel: `field-error.<channel>.<reason>`. */
export const CHANNEL_FIELD_REASONS = ['telegram.invalid-token', 'ntfy.invalid-token'] as const;

const SEND_SET: ReadonlySet<string> = new Set(SEND_REASONS);
const FIELD_SET: ReadonlySet<string> = new Set(FIELD_REASONS);
const CHANNEL_SET: ReadonlySet<string> = new Set(CHANNEL_FIELD_REASONS);

/** Why a message was not sent, in plain words. `http` fills the places that name the server's answer. */
export function sendReasonText(code: string, http: number | null, i18n: Translator): string {
  return i18n.t(SEND_SET.has(code) ? `error.${code}` : 'error.unknown', {http: http ?? '?'});
}

/** Why a value was refused. */
export function fieldReasonText(channel: ChannelId, code: string, i18n: Translator): string {
  if (CHANNEL_SET.has(`${channel}.${code}`)) {
    return i18n.t(`field-error.${channel}.${code}`);
  }

  return i18n.t(FIELD_SET.has(code) ? `field-error.${code}` : 'field-error.unknown');
}

/**
 * A call that failed in a way that has no field to blame. While saving, a refusal means the channel was not saved; for
 * a test or a chat search it means the request was not accepted.
 */
export const failureText = (failure: ApiFailure, i18n: Translator, during: 'save' | 'request' = 'save'): string => {
  if (failure.error === 'unavailable' || failure.status >= 500) {
    return i18n.t('error.service');
  } else if (failure.error === 'not-configured') {
    return sendReasonText('not-configured', null, i18n);
  }

  return i18n.t(during === 'save' ? 'save.failed' : 'error.refused');
};
