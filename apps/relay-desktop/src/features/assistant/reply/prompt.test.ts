// SPDX-License-Identifier: Apache-2.0
import { UNTRUSTED_DATA_RULE } from '@frapto/agent-core/browser';
import { describe, expect, it } from 'vitest';
import { SYSTEM_PROMPT } from './prompt';

describe('SYSTEM_PROMPT', () => {
  it('contains the untrusted-data rule and the no-tools statement in both languages', () => {
    for (const lang of ['ja', 'en'] as const) {
      const p = SYSTEM_PROMPT(lang);
      expect(p, lang).toContain(UNTRUSTED_DATA_RULE);
      expect(p, lang).toMatch(lang === 'ja' ? /ツールは(ありません|無い)/ : /no tools/i);
      expect(p, lang).toContain('```toml');
      expect(p, lang).toContain('[redacted]');
    }
  });

  it('answers in the language of the UI', () => {
    expect(SYSTEM_PROMPT('ja')).toMatch(/日本語/);
    expect(SYSTEM_PROMPT('en')).toMatch(/English/);
    expect(SYSTEM_PROMPT('ja')).not.toBe(SYSTEM_PROMPT('en'));
  });

  it('never interpolates any data: same output on every call, nothing from outside', () => {
    for (const lang of ['ja', 'en'] as const) {
      expect(SYSTEM_PROMPT(lang)).toBe(SYSTEM_PROMPT(lang));
      expect(SYSTEM_PROMPT(lang).length).toBeLessThan(4000);
    }
    // not even a language value that is not one of the two reaches the text
    const odd = SYSTEM_PROMPT('<img src=x>' as unknown as 'ja');
    expect(odd).not.toContain('<img');
    expect(odd).toBe(SYSTEM_PROMPT('en'));
  });

  it('tells the model it cannot change anything and must not ask for or write secrets', () => {
    expect(SYSTEM_PROMPT('en')).toMatch(/cannot (run|execute|apply)/i);
    expect(SYSTEM_PROMPT('en')).toMatch(/never ask for a secret/i);
    expect(SYSTEM_PROMPT('en')).toMatch(/never write one/i);
    expect(SYSTEM_PROMPT('ja')).toMatch(/秘密の値.*尋ねてはいけません/);
  });
});
