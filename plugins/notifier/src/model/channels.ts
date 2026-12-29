import type {ChannelId} from './api';

export interface FieldDef {
  name: string;
  /** Held on the device and never shown again: the page can only replace it. */
  secret?: boolean;
  /** A secret the channel can do without. */
  optional?: boolean;
  /** Has a line of explanation under it. */
  hint?: boolean;
  select?: readonly string[];
  placeholder?: string;
}

export interface ChannelDef {
  id: ChannelId;
  fields: readonly FieldDef[];
  /** The field that says where the secrets are sent: a new value asks for every secret again. */
  address?: string;
  /** A secret that is itself the address: a new value asks for the other secrets again. */
  secretAddress?: string;
}

export const CHANNELS: Record<ChannelId, ChannelDef> = {
  telegram: {
    id: 'telegram',
    fields: [
      {name: 'token', secret: true},
      {name: 'chat', hint: true},
      {name: 'api', hint: true, placeholder: 'https://api.telegram.org'},
      {name: 'proxy', hint: true, placeholder: 'http://192.168.1.2:3128'},
    ],
    address: 'api',
  },
  ntfy: {
    id: 'ntfy',
    fields: [
      {name: 'server', placeholder: 'https://ntfy.sh'},
      {name: 'topic', secret: true, hint: true},
      {name: 'token', secret: true, optional: true},
      {name: 'priority', select: ['1', '2', '3', '4', '5']},
      {name: 'proxy', hint: true, placeholder: 'http://192.168.1.2:3128'},
    ],
    address: 'server',
  },
  webhook: {
    id: 'webhook',
    fields: [
      {name: 'url', secret: true, hint: true, placeholder: 'https://'},
      {name: 'header', secret: true, optional: true, hint: true},
      {name: 'label', hint: true},
      {name: 'proxy', hint: true, placeholder: 'http://192.168.1.2:3128'},
    ],
    secretAddress: 'url',
  },
};

export const secretsOf = (def: ChannelDef): FieldDef[] => def.fields.filter((field) => field.secret === true);

export const plainFieldsOf = (def: ChannelDef): FieldDef[] => def.fields.filter((field) => field.secret !== true);
