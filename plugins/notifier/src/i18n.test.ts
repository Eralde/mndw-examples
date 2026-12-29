import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {enCatalog, ruCatalog} from './test-support/catalogs';
import {CHANNEL_FIELD_REASONS, FIELD_REASONS, SEND_REASONS} from './model/error-text';
import {CHANNELS} from './model/channels';

const flat = (catalog: Record<string, unknown>): Record<string, string> => {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(catalog)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }

  return result;
};

/** The names of the arguments a message uses, plural branches included. */
function placeholders(message: string): string[] {
  const names = new Set<string>();

  for (const match of message.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)) {
    names.add(match[1] ?? '');
  }

  return [...names].sort();
}

const backend = (name: string): string => readFileSync(`backend/${name}`, 'utf8');

describe('the catalogs', () => {
  const en = flat(enCatalog);
  const ru = flat(ruCatalog);

  it('hold the same keys in English and Russian', () => {
    expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort());
  });

  it('use the same placeholders in both languages', () => {
    for (const key of Object.keys(en)) {
      expect(placeholders(ru[key] ?? ''), key).toEqual(placeholders(en[key] ?? ''));
    }
  });

  it('call the device a device, never a router', () => {
    expect(Object.values(en).filter((text) => /router/i.test(text))).toEqual([]);
    expect(Object.values(ru).filter((text) => /роутер|маршрутизатор/i.test(text))).toEqual([]);
  });

  it('describe the plugin in both languages', () => {
    expect(enCatalog.manifest.label).toBe('Notifier');
    expect(ruCatalog.manifest.label).not.toBe('');
  });

  it('say why a send failed, for every reason the backend gives', () => {
    const reasons = new Set(
      [
        ...backend('channels.lua').matchAll(
          /failure\("(?:retry|stop|drop)", (?:http == 408 and "timeout" or )?"([a-z-]+)"/g,
        ),
      ]
        .map((match) => match[1]),
    );

    // The backend names these, and the page must have words for each.
    for (const reason of reasons) {
      expect(SEND_REASONS, reason).toContain(reason);
    }

    // `certificate-time` is made by the queue when a certificate is refused again and again.
    expect(backend('sender.lua')).toContain('certificate-time');
    expect(SEND_REASONS).toContain('certificate-time');

    for (const reason of SEND_REASONS) {
      expect(en[`error.${reason}`], reason).toBeTruthy();
      expect(ru[`error.${reason}`], reason).toBeTruthy();
    }
  });

  it('say why a value was refused, for every reason the backend gives', () => {
    // The language is not a field of a channel: the general card shows one text for any refusal.
    const reasons = new Set(
      [...backend('main.lua').matchAll(/"(invalid-[a-z]+|required|secret-required)"/g)]
        .map((match) => match[1])
        .filter((reason) => reason !== 'invalid-language'),
    );

    for (const reason of reasons) {
      expect([...FIELD_REASONS, ...CHANNEL_FIELD_REASONS.map((key) => key.split('.')[1])], reason).toContain(reason);
    }

    for (const reason of FIELD_REASONS) {
      expect(en[`field-error.${reason}`], reason).toBeTruthy();
      expect(ru[`field-error.${reason}`], reason).toBeTruthy();
    }

    for (const key of CHANNEL_FIELD_REASONS) {
      expect(en[`field-error.${key}`], key).toBeTruthy();
      expect(ru[`field-error.${key}`], key).toBeTruthy();
    }
  });

  it('label every field and every choice of every channel', () => {
    for (const def of Object.values(CHANNELS)) {
      expect(en[`channel.${def.id}`]).toBeTruthy();
      expect(en[`channel.${def.id}.about`]).toBeTruthy();

      for (const field of def.fields) {
        expect(en[`field.${def.id}.${field.name}`], field.name).toBeTruthy();
        expect(ru[`field.${def.id}.${field.name}`], field.name).toBeTruthy();

        if (field.hint === true) {
          expect(en[`hint.${def.id}.${field.name}`], field.name).toBeTruthy();
          expect(ru[`hint.${def.id}.${field.name}`], field.name).toBeTruthy();
        }

        for (const option of field.select ?? []) {
          expect(en[`${field.name}.${option}`], option).toBeTruthy();
          expect(ru[`${field.name}.${option}`], option).toBeTruthy();
        }
      }
    }
  });

  it('say which proxies work: HTTP ones, and not SOCKS, which wget cannot use', () => {
    for (const id of ['telegram', 'ntfy', 'webhook']) {
      expect(en[`hint.${id}.proxy`], id).toMatch(/HTTP proxy works; a SOCKS proxy does not/);
      expect(ru[`hint.${id}.proxy`], id).toMatch(/HTTP-прокси, SOCKS-прокси не работает/);
    }

    expect(en['field-error.invalid-proxy']).toContain('SOCKS');
    expect(ru['field-error.invalid-proxy']).toContain('SOCKS');
  });

  it('keep the messages a person receives free of plural syntax, which the backend cannot expand', () => {
    for (const catalog of [en, ru]) {
      for (const [key, text] of Object.entries(catalog)) {
        if (key.startsWith('message.') || key.startsWith('unit.')) {
          expect(text, key).not.toMatch(/\{[^}]*,\s*(plural|select)/);
        }
      }
    }
  });

  it('give the backend the messages as they are written in the catalogs', () => {
    expect(() => execFileSync('node', ['scripts/sync-texts.mjs', '--check'], {stdio: 'pipe'})).not.toThrow();
  });
});
