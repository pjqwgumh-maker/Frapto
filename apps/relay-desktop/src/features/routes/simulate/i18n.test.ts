// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import en from '../../../i18n/en.json';
import ja from '../../../i18n/ja.json';
import { REASON_I18N } from './reasons';
import { SIMULATE_ERROR_I18N } from './useSimulate';

const texts = { en: en as Record<string, string>, ja: ja as Record<string, string> };

describe('simulate texts', () => {
  it.each(['en', 'ja'] as const)('%s has a sentence for every reason and every error', (lang) => {
    for (const key of [...Object.values(REASON_I18N), ...Object.values(SIMULATE_ERROR_I18N)]) {
      expect(texts[lang][key], `${lang} ${key}`).toBeTruthy();
    }
  });
  it('no text interpolates anything: a reason or error never carries a relay string', () => {
    for (const lang of ['en', 'ja'] as const) {
      for (const key of [...Object.values(REASON_I18N), ...Object.values(SIMULATE_ERROR_I18N)]) {
        expect(texts[lang][key]).not.toMatch(/\{\{/);
      }
    }
  });
  it('the unknown reason is a fixed sentence that says it is not known', () => {
    expect(texts.ja[REASON_I18N.unknown]).toContain('理由は不明です');
  });
});
