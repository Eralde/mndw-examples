export type ChannelId = 'telegram' | 'ntfy' | 'webhook';

export const CHANNEL_IDS: readonly ChannelId[] = ['telegram', 'ntfy', 'webhook'];

export type Language = 'en' | 'ru';

/** What went wrong with the last send of a channel; `code` is one of the reasons the page words. */
export interface LastError {
  code: string;
  /** Unix seconds on the device. */
  at: number;
  http: number | null;
}

export interface ChannelState {
  enabled: boolean;
  /** Everything needed to send is set. */
  configured: boolean;
  /** The values that may be shown, by field name (`chat`, `api`, `priority`, …). */
  values: Record<string, string>;
  /** For each secret: whether the device holds one. The page never gets the value. */
  secrets: Record<string, boolean>;
  waiting: number;
  /** When the oldest waiting message was written. */
  oldest: number | null;
  /** The reason the channel stopped, until the settings are saved again. */
  stopped: string | null;
  nextTryAt: number | null;
  lastOk: number | null;
  lastError: LastError | null;
}

export interface Snapshot {
  language: Language;
  restartNotice: boolean;
  /** Which wget the device has, or `none`. */
  wget: string;
  /** The device's clock, in Unix seconds, when the snapshot was made. */
  now: number;
  channels: Record<ChannelId, ChannelState>;
}

export interface Diagnostics {
  wget: string;
  counters: Record<string, number | null>;
}

/** A refusal or a failure of a call the page can word. */
export interface ApiFailure {
  status: number;
  /** `invalid`, `not-configured`, `timeout`, … or `unavailable` when nothing sensible came back. */
  error: string;
  code: string | null;
  field: string | null;
}

export type Reply<T> = {ok: true; value: T} | {ok: false; failure: ApiFailure};

/** How a test message ended. */
export type SendResult = {ok: true} | {ok: false; code: string; http: number | null};

export interface Chat {
  id: string;
  title: string;
  type: string;
}

export type ChatSearch = {ok: true; chats: Chat[]} | {ok: false; code: string; http: number | null};

/** What the page sends when it saves a channel. A secret that is left out stays as it is. */
export interface ChannelInput {
  id: ChannelId;
  /** Left out for a channel that is set up: its switch saves on its own. */
  enabled?: boolean;
  values: Record<string, string | number>;
  /** The secrets that are typed new. */
  secrets: Record<string, string>;
  /** The secrets to take away from the device. An empty or missing secret above keeps the one that is held. */
  removeSecrets: string[];
}
