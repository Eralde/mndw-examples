import type {BackendClient} from '@mndw/sdk';
import type {
  ApiFailure,
  ChannelId,
  ChannelInput,
  ChannelState,
  ChatSearch,
  Diagnostics,
  KindsChange,
  Language,
  Reply,
  SendResult,
  Snapshot,
} from '../model/api';
import {
  decodeChannel,
  decodeChatSearch,
  decodeDiagnostics,
  decodeFailure,
  decodeSendResult,
  decodeSnapshot,
} from '../model/decode';

/** The backend refused or garbled a request that has no failure of its own to show (the state). */
export class NotifyAnswerError extends Error {
  public readonly failure: ApiFailure;

  constructor(failure: ApiFailure) {
    super(`notification backend answered ${failure.status}: ${failure.error}`);
    this.name = 'NotifyAnswerError';
    this.failure = failure;
  }
}

const readBody = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

/** The backend's routes as typed calls. A request the gateway cannot deliver rejects, as `backend.fetch` does. */
export class NotifyClient {
  private readonly backend: BackendClient;

  constructor(backend: BackendClient) {
    this.backend = backend;
  }

  public async state(signal?: AbortSignal): Promise<Snapshot> {
    const response = await this.backend.fetch('state', {signal});
    const body = await readBody(response);

    if (!response.ok) {
      throw new NotifyAnswerError(decodeFailure(response.status, body));
    }

    return decodeSnapshot(body);
  }

  public async diagnostics(signal?: AbortSignal): Promise<Diagnostics> {
    const response = await this.backend.fetch('diagnostics', {signal});
    const body = await readBody(response);

    if (!response.ok) {
      throw new NotifyAnswerError(decodeFailure(response.status, body));
    }

    return decodeDiagnostics(body);
  }

  public async saveGeneral(general: {language: Language}, signal?: AbortSignal): Promise<Reply<Snapshot>> {
    return await this.reply('settings', {body: {...general}, signal}, decodeSnapshot);
  }

  /** Changes what is told about. Only what the change names is changed, so two switches never undo each other. */
  public async saveKinds(change: KindsChange, signal?: AbortSignal): Promise<Reply<Snapshot>> {
    return await this.reply('settings', {body: {kinds: change}, signal}, decodeSnapshot);
  }

  public async saveChannel(input: ChannelInput, signal?: AbortSignal): Promise<Reply<ChannelState>> {
    const body = {
      id: input.id,
      ...(input.enabled === undefined ? {} : {enabled: input.enabled}),
      ...input.values,
      secrets: input.secrets,
      removeSecrets: input.removeSecrets,
    };

    return await this.reply('channel-save', {body, signal}, (answer) => decodeChannel(answer, input.id));
  }

  /** Turns a channel on or off: the body holds nothing else, so nothing else changes. */
  public async setEnabled(id: ChannelId, enabled: boolean, signal?: AbortSignal): Promise<Reply<ChannelState>> {
    return await this.reply('channel-save', {body: {id, enabled}, signal}, (answer) => decodeChannel(answer, id));
  }

  public async test(id: ChannelId, signal?: AbortSignal): Promise<Reply<SendResult>> {
    return await this.reply('channel-test', {body: {id}, signal}, decodeSendResult);
  }

  public async discard(id: ChannelId, signal?: AbortSignal): Promise<Reply<ChannelState>> {
    return await this.reply('channel-clear', {body: {id}, signal}, (answer) => decodeChannel(answer, id));
  }

  /** Takes everything of a channel away: one request, and the device does all of it or none. */
  public async resetChannel(id: ChannelId, signal?: AbortSignal): Promise<Reply<ChannelState>> {
    return await this.reply('channel-reset', {body: {id}, signal}, (answer) => decodeChannel(answer, id));
  }

  /** Lists the chats that wrote to the bot. A token that is left out is the stored one. */
  public async findChats(
    input: {token?: string; api: string; proxy: string},
    signal?: AbortSignal,
  ): Promise<Reply<ChatSearch>> {
    return await this.reply('telegram-chats', {body: {...input}, signal}, decodeChatSearch);
  }

  private async reply<T>(
    route: string,
    options: {body?: Record<string, unknown>; signal?: AbortSignal},
    decode: (body: unknown) => T,
  ): Promise<Reply<T>> {
    const response = await this.backend.fetch(route, options);
    const body = await readBody(response);

    if (!response.ok) {
      return {ok: false, failure: decodeFailure(response.status, body)};
    }

    return {ok: true, value: decode(body)};
  }
}
