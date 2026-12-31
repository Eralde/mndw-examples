import {
  type ApiFailure,
  CHANNEL_IDS,
  type ChannelState,
  type Chat,
  type ChatSearch,
  type Diagnostics,
  KIND_IDS,
  type KindId,
  type Kinds,
  type LastError,
  NOTICE_LEVELS,
  type NoticeLevel,
  type NoticePlugin,
  type SendResult,
  type Snapshot,
} from './api';
import {CHANNELS, plainFieldsOf, secretsOf} from './channels';

/** The backend answered with something the page cannot read. */
export class AnswerError extends Error {
  constructor(what: string) {
    super(`unexpected answer: ${what}`);
    this.name = 'AnswerError';
  }
}

type Raw = Record<string, unknown>;

const record = (value: unknown, what: string): Raw => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AnswerError(what);
  }

  return value as Raw;
};

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string') {
    throw new AnswerError(what);
  }

  return value;
};

const flag = (value: unknown, what: string): boolean => {
  if (typeof value !== 'boolean') {
    throw new AnswerError(what);
  }

  return value;
};

const whole = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AnswerError(what);
  }

  return value;
};

const optionalNumber = (value: unknown, what: string): number | null =>
  value === undefined || value === null ? null : whole(value, what);

const optionalText = (value: unknown, what: string): string | null =>
  value === undefined || value === null ? null : text(value, what);

const lastError = (value: unknown): LastError | null => {
  if (value === undefined || value === null) {
    return null;
  }

  const raw = record(value, 'lastError');

  return {code: text(raw.code, 'lastError.code'), at: whole(raw.at, 'lastError.at'),
    http: optionalNumber(raw.http, 'lastError.http')};
};

export const decodeChannel = (value: unknown, id: keyof typeof CHANNELS): ChannelState => {
  const raw = record(value, `channels.${id}`);
  const def = CHANNELS[id];
  const values: Record<string, string> = {};
  const secrets: Record<string, boolean> = {};
  const rawSecrets = record(raw.secrets, `${id}.secrets`);

  for (const field of plainFieldsOf(def)) {
    const found = raw[field.name];

    values[field.name] = typeof found === 'number' ? String(found) : text(found, `${id}.${field.name}`);
  }

  for (const field of secretsOf(def)) {
    secrets[field.name] = flag(rawSecrets[field.name], `${id}.secrets.${field.name}`);
  }

  return {
    enabled: flag(raw.enabled, `${id}.enabled`),
    configured: flag(raw.configured, `${id}.configured`),
    values,
    secrets,
    waiting: whole(raw.waiting, `${id}.waiting`),
    oldest: optionalNumber(raw.oldest, `${id}.oldest`),
    stopped: optionalText(raw.stopped, `${id}.stopped`),
    nextTryAt: optionalNumber(raw.nextTryAt, `${id}.nextTryAt`),
    lastOk: optionalNumber(raw.lastOk, `${id}.lastOk`),
    lastError: lastError(raw.lastError),
  };
};

export const decodeKinds = (value: unknown): Kinds => {
  const raw = record(value, 'kinds');
  const on = (id: KindId): boolean => flag(record(raw[id], `kinds.${id}`).on, `kinds.${id}.on`);
  const notices = record(raw.notices, 'kinds.notices');
  const clients = record(raw.clients, 'kinds.clients');
  const level = notices.level as NoticeLevel;

  if (!NOTICE_LEVELS.includes(level)) {
    throw new AnswerError('kinds.notices.level');
  }

  const kinds = Object.fromEntries(KIND_IDS.map((id) => [id, {on: on(id)}])) as unknown as Kinds;

  return {
    ...kinds,
    notices: {on: on('notices'), level},
    clients: {on: on('clients'), random: flag(clients.random, 'kinds.clients.random')},
  };
};

const decodePlugin = (value: unknown): NoticePlugin => {
  const raw = record(value, 'noticePlugin');

  return {
    id: text(raw.id, 'noticePlugin.id'),
    label: text(raw.label, 'noticePlugin.label'),
    on: flag(raw.on, 'noticePlugin.on'),
  };
};

export const decodeSnapshot = (body: unknown): Snapshot => {
  const raw = record(body, 'state');
  const channels = record(raw.channels, 'channels');
  const language = text(raw.language, 'language');

  if (language !== 'en' && language !== 'ru') {
    throw new AnswerError('language');
  }

  const [telegram, ntfy, webhook] = CHANNEL_IDS.map((id) => decodeChannel(channels[id], id));

  if (telegram === undefined || ntfy === undefined || webhook === undefined) {
    throw new AnswerError('channels');
  }

  return {
    language,
    kinds: decodeKinds(raw.kinds),
    noticePlugins: (Array.isArray(raw.noticePlugins) ? raw.noticePlugins : []).map(decodePlugin),
    wget: text(raw.wget, 'wget'),
    now: whole(raw.now, 'now'),
    channels: {telegram, ntfy, webhook},
  };
};

export const decodeDiagnostics = (body: unknown): Diagnostics => {
  const raw = record(body, 'diagnostics');
  const counters: Diagnostics['counters'] = {};

  for (const [name, value] of Object.entries(record(raw.counters, 'counters'))) {
    counters[name] = typeof value === 'number' ? value : null;
  }

  return {wget: text(raw.wget, 'wget'), bus: text(raw.bus, 'bus'), counters};
};

/** A failed call as the backend words it; anything else becomes `unavailable`. */
export const decodeFailure = (status: number, body: unknown): ApiFailure => {
  if (typeof body !== 'object' || body === null) {
    return {status, error: 'unavailable', code: null, field: null};
  }

  const raw = body as Raw;

  return {
    status,
    error: typeof raw.error === 'string' ? raw.error : 'unavailable',
    code: typeof raw.code === 'string' ? raw.code : null,
    field: typeof raw.field === 'string' ? raw.field : null,
  };
};

export const decodeSendResult = (body: unknown): SendResult => {
  const raw = record(body, 'test result');

  if (flag(raw.ok, 'ok')) {
    return {ok: true};
  }

  return {ok: false, code: text(raw.code, 'code'), http: optionalNumber(raw.http, 'http')};
};

const decodeChat = (value: unknown): Chat => {
  const raw = record(value, 'chat');

  return {id: text(raw.id, 'chat.id'), title: text(raw.title, 'chat.title'), type: text(raw.type, 'chat.type')};
};

export const decodeChatSearch = (body: unknown): ChatSearch => {
  const raw = record(body, 'chats');

  if (!flag(raw.ok, 'ok')) {
    return {ok: false, code: text(raw.code, 'code'), http: optionalNumber(raw.http, 'http')};
  }

  if (!Array.isArray(raw.chats)) {
    throw new AnswerError('chats');
  }

  return {ok: true, chats: raw.chats.map(decodeChat)};
};
