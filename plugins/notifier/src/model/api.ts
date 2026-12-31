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

/** What a person can ask to be told about, in the order of the page. */
export const KIND_IDS = [
  'restart',
  'connection',
  'extenders',
  'storage',
  'plugin-failed',
  'mndw-updated',
  'notices',
  'clients',
] as const;

export type KindId = typeof KIND_IDS[number];

export type NoticeLevel = 'all' | 'warning' | 'error';

export const NOTICE_LEVELS: readonly NoticeLevel[] = ['all', 'warning', 'error'];

export interface Kinds {
  restart: {on: boolean};
  connection: {on: boolean};
  extenders: {on: boolean};
  storage: {on: boolean};
  'plugin-failed': {on: boolean};
  'mndw-updated': {on: boolean};
  notices: {on: boolean; level: NoticeLevel};
  /** `random`: also the clients whose address is a random one. */
  clients: {on: boolean; random: boolean};
}

/** A plugin that has written a message, with the switch for its messages. */
export interface NoticePlugin {
  id: string;
  label: string;
  on: boolean;
}

/** The change a switch makes: only what is named changes. */
export interface KindsChange {
  restart?: {on: boolean};
  connection?: {on: boolean};
  extenders?: {on: boolean};
  storage?: {on: boolean};
  'plugin-failed'?: {on: boolean};
  'mndw-updated'?: {on: boolean};
  notices?: {on?: boolean; level?: NoticeLevel; plugins?: Record<string, boolean>};
  clients?: {on?: boolean; random?: boolean};
}

export interface Snapshot {
  language: Language;
  kinds: Kinds;
  noticePlugins: NoticePlugin[];
  /** Which wget the device has, or `none`. */
  wget: string;
  /** The device's clock, in Unix seconds, when the snapshot was made. */
  now: number;
  channels: Record<ChannelId, ChannelState>;
}

export interface Diagnostics {
  wget: string;
  /** How the reading of the event bus stands: `ok`, `starting`, `no-service`, `not-permitted`, `closed`, or a refusal. */
  bus: string;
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
