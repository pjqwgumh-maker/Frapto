// SPDX-License-Identifier: Apache-2.0
//
// Every sentence the CLI says to a person lives in en.ts and ja.ts (the same keys, the same {placeholders};
// messages.test.ts enforces both). What the model is told (system prompt, tool descriptions) is English only and
// lives in agent-core.
import { en } from './en.ts';
import { ja } from './ja.ts';

export type Lang = 'en' | 'ja';
export type MessageKey = keyof typeof en;
export type Params = Record<string, string | number>;
export type Translator = (key: MessageKey, params?: Params) => string;

export const catalogs: Record<Lang, Record<MessageKey, string>> = { en, ja };

/**
 * Fills `{name}` placeholders. A value is inserted as text: it is never searched again for placeholders and
 * `$&`-style replacement patterns have no meaning. An unknown placeholder stays as it is.
 */
export function format(template: string, params: Params = {}): string {
  return template.replace(/\{([a-z_]+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole,
  );
}

export function createTranslator(lang: Lang): Translator {
  const table = catalogs[lang];
  return (key, params) => format(table[key], params);
}

const startsWithJa = (v: string | undefined): boolean => /^ja/i.test((v ?? '').trim());

/**
 * FRAPTO_LANG=ja|en, then the file's `language` (when not "auto"), then LC_ALL, then LANG (a value starting with
 * "ja" is Japanese). An empty variable does not count; an unknown FRAPTO_LANG is ignored.
 */
export function detectLanguage(
  env: Record<string, string | undefined>,
  configured: 'auto' | 'ja' | 'en' = 'auto',
): Lang {
  const forced = (env['FRAPTO_LANG'] ?? '').trim().toLowerCase();
  if (forced === 'ja' || forced === 'en') return forced;
  if (configured === 'ja' || configured === 'en') return configured;
  const locale = [env['LC_ALL'], env['LANG']].find((v) => v !== undefined && v.trim() !== '');
  return startsWithJa(locale) ? 'ja' : 'en';
}
