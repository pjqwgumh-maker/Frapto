// SPDX-License-Identifier: Apache-2.0
import { DETAIL_CODES, LOOP_ERROR_CODES } from '@frapto/agent-core';
import { describe, expect, it } from 'vitest';
import { createTranslator, detectLanguage, format } from './index.ts';
import { en } from './en.ts';
import { ja } from './ja.ts';

describe('messages', () => {
  it('ja and en have identical key sets', () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
  });

  it('every message is a non-empty string and ja differs from en', () => {
    for (const k of Object.keys(en) as (keyof typeof en)[]) {
      expect(typeof en[k]).toBe('string');
      expect(en[k].length).toBeGreaterThan(0);
      expect(ja[k].length).toBeGreaterThan(0);
    }
    // a message that was copied over untranslated is a bug unless it is a pure placeholder or a command line
    const same = (Object.keys(en) as (keyof typeof en)[]).filter(
      (k) => en[k] === ja[k] && /[A-Za-z]{4,}/.test(en[k].replace(/\{[a-z_]+\}/g, '')),
    );
    expect(same).toEqual([]);
  });

  it('every loop error code and every shown detail code has a sentence in both languages', () => {
    for (const code of LOOP_ERROR_CODES) {
      expect(en, code).toHaveProperty(`tui.error.${code}`);
      expect(ja, code).toHaveProperty(`tui.error.${code}`);
    }
    // `log_broken` and `checkpoint_failed` come with an `error` event, which has its own sentence
    const shown = DETAIL_CODES.filter((c) => c !== 'log_broken' && c !== 'checkpoint_failed');
    expect(shown).toHaveLength(DETAIL_CODES.length - 2);
    for (const code of shown) {
      expect(en, code).toHaveProperty(`tui.detail.${code}`);
      expect(ja, code).toHaveProperty(`tui.detail.${code}`);
    }
  });

  it('ja and en use the same placeholders in every message', () => {
    const names = (s: string): string[] =>
      [...s.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]!).sort();
    for (const k of Object.keys(en) as (keyof typeof en)[]) {
      expect(names(ja[k]), k).toEqual(names(en[k]));
    }
  });

  it('format fills placeholders, leaves unknown ones and never evaluates a value', () => {
    expect(format('a {x} b {y}', { x: 1, y: '{x}' })).toBe('a 1 b {x}');
    expect(format('a {missing}', {})).toBe('a {missing}');
    expect(format('$& {x}', { x: '$&' })).toBe('$& $&');
  });

  it('createTranslator picks the catalogue and fills params', () => {
    expect(createTranslator('en')('usage.unknown_option', { name: '--x' })).toContain('--x');
    expect(createTranslator('ja')('usage.unknown_option', { name: '--x' })).toMatch(/[ぁ-ん]/);
  });

  describe('language detection', () => {
    const table: [string, Record<string, string>, 'auto' | 'ja' | 'en' | undefined, 'ja' | 'en'][] =
      [
        ['nothing set', {}, undefined, 'en'],
        ['LANG ja_JP.UTF-8', { LANG: 'ja_JP.UTF-8' }, undefined, 'ja'],
        ['LANG ja', { LANG: 'ja' }, undefined, 'ja'],
        ['LANG en_US.UTF-8', { LANG: 'en_US.UTF-8' }, undefined, 'en'],
        ['LANG C', { LANG: 'C' }, undefined, 'en'],
        [
          'LC_ALL beats LANG (ja over en)',
          { LC_ALL: 'ja_JP.UTF-8', LANG: 'en_US.UTF-8' },
          undefined,
          'ja',
        ],
        [
          'LC_ALL beats LANG (en over ja)',
          { LC_ALL: 'en_US.UTF-8', LANG: 'ja_JP.UTF-8' },
          undefined,
          'en',
        ],
        ['empty LC_ALL does not count', { LC_ALL: '', LANG: 'ja_JP.UTF-8' }, undefined, 'ja'],
        [
          'FRAPTO_LANG=ja beats the locale',
          { FRAPTO_LANG: 'ja', LANG: 'en_US.UTF-8' },
          undefined,
          'ja',
        ],
        [
          'FRAPTO_LANG=en beats the locale',
          { FRAPTO_LANG: 'en', LANG: 'ja_JP.UTF-8' },
          undefined,
          'en',
        ],
        ['FRAPTO_LANG is case-insensitive', { FRAPTO_LANG: 'JA' }, undefined, 'ja'],
        [
          'an unknown FRAPTO_LANG is ignored',
          { FRAPTO_LANG: 'fr', LANG: 'ja_JP.UTF-8' },
          undefined,
          'ja',
        ],
        ['config ja beats the locale', { LANG: 'en_US.UTF-8' }, 'ja', 'ja'],
        ['config en beats the locale', { LANG: 'ja_JP.UTF-8' }, 'en', 'en'],
        ['config auto follows the locale', { LANG: 'ja_JP.UTF-8' }, 'auto', 'ja'],
        ['FRAPTO_LANG beats the config', { FRAPTO_LANG: 'en' }, 'ja', 'en'],
      ];
    it.each(table)('%s', (_n, env, configured, expected) => {
      expect(detectLanguage(env, configured)).toBe(expected);
    });
  });
});
