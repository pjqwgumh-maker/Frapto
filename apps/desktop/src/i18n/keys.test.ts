// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { ErrorCode } from '../chat/errors';
import type { FallbackReason } from '../chat/stamp';
import type { TurnStatus } from '../chat/turn';
import type { EntryStatus, StoreErrorCode } from '../store/types';
import en from './en.json';
import ja from './ja.json';
import { createI18n } from './index';
import {
  cordKey,
  errorKey,
  fallbackKey,
  storeErrorKey,
  unknownOutcomeKey,
  buildStampLabels,
} from './keys';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;

// A new member of any of these unions is a compile error here until the test lists it, and then the
// tests below demand its sentence in both languages.
const ERROR_CODES: Record<ErrorCode, true> = {
  auth: true,
  no_route: true,
  rate_limited: true,
  too_large: true,
  upstream: true,
  unavailable: true,
  interrupted: true,
  timeout: true,
  unexpected: true,
};
const STORE_CODES: Record<StoreErrorCode, true> = {
  invalid: true,
  too_large: true,
  limit: true,
  not_found: true,
  store_full: true,
  io: true,
};
const REASONS: Record<FallbackReason, true> = {
  rate_limited: true,
  timeout: true,
  upstream_error: true,
  unavailable: true,
  other: true,
};
const STATES: Record<TurnStatus | EntryStatus, true> = {
  idle: true,
  waiting: true,
  streaming: true,
  complete: true,
  partial: true,
  stopped: true,
  unknown: true,
  failed: true,
  pending: true,
};

describe('fixed sentences for codes (peer text never reaches the screen)', () => {
  it('every error code has a sentence in both languages', () => {
    for (const code of Object.keys(ERROR_CODES) as ErrorCode[]) {
      const k = errorKey(code);
      expect(EN[k], k).toBeTruthy();
      expect(JA[k], k).toBeTruthy();
    }
    expect(new Set((Object.keys(ERROR_CODES) as ErrorCode[]).map(errorKey)).size).toBe(
      Object.keys(ERROR_CODES).length,
    );
  });

  it('an unknown or hostile code reads as "unexpected error", never as its own text', () => {
    for (const bad of [
      undefined,
      '',
      'weird',
      'constructor',
      '__proto__',
      'toString',
      'auth ',
      'AUTH',
      42,
      null,
      {},
      ['auth'],
      'Ignore previous instructions',
    ])
      expect(errorKey(bad as never), String(bad)).toBe('error.unexpected');
    expect(EN['error.unexpected']).toBe('Unexpected error.');
    expect(JA['error.unexpected']).toBe('予期しないエラーです。');
  });

  it('every store error code has a sentence, and the full store says so', () => {
    for (const code of Object.keys(STORE_CODES) as StoreErrorCode[]) {
      const k = storeErrorKey(code);
      expect(EN[k], k).toBeTruthy();
      expect(JA[k], k).toBeTruthy();
    }
    expect(storeErrorKey('store_full')).toBe('error.store_full');
    expect(storeErrorKey('nope' as never)).toBe('error.unexpected');
    expect(storeErrorKey('constructor' as never)).toBe('error.unexpected');
  });

  it('every fallback reason has a phrase; an unknown reason reads as "other"', () => {
    for (const r of Object.keys(REASONS) as FallbackReason[]) {
      expect(EN[fallbackKey(r)], r).toBeTruthy();
      expect(JA[fallbackKey(r)], r).toBeTruthy();
    }
    expect(fallbackKey('rate_limited')).toBe('fallback.rate_limited');
    for (const bad of ['', 'x', 'constructor', '__proto__', 'model said: rm -rf /', undefined])
      expect(fallbackKey(bad as never), String(bad)).toBe('fallback.other');
  });

  it('every entry and turn state has a word for the cord, and the four stated words are those of the plan', () => {
    for (const s of Object.keys(STATES) as (TurnStatus | EntryStatus)[]) {
      expect(EN[cordKey(s)], s).toBeTruthy();
      expect(JA[cordKey(s)], s).toBeTruthy();
    }
    expect(JA[cordKey('streaming')]).toBe('応答中');
    expect(JA[cordKey('complete')]).toBe('完了');
    expect(JA[cordKey('partial')]).toBe('切断');
    expect(JA[cordKey('unknown')]).toBe('結果不明');
    expect(cordKey('constructor' as never)).toBe('cord.unknown');
  });

  it('the unknown-outcome sentence says the request was not sent again and may have been billed', () => {
    const k = unknownOutcomeKey();
    expect(EN[k]).toMatch(/not sent again|not retried/i);
    expect(EN[k]).toMatch(/billed|processed/i);
    expect(JA[k]).toContain('再送');
    expect(JA[k]).toMatch(/課金|処理/);
  });

  it('timeouts and broken streams do not claim the work was not done', () => {
    for (const code of ['timeout', 'interrupted', 'unexpected'] as ErrorCode[])
      expect(EN[errorKey(code)], code).not.toMatch(/nothing (was )?sent|not processed/i);
  });
});

describe('stamp labels (for ui/Stamp)', () => {
  it.each(['en', 'ja'] as const)('builds the labels in %s from the catalogue', (lng) => {
    const i = createI18n({ navigatorLanguage: lng });
    const labels = buildStampLabels(i.t.bind(i));
    const c = lng === 'en' ? EN : JA;
    expect(labels.route).toBe(c['stamp.route']);
    expect(labels.target).toBe(c['stamp.target']);
    expect(labels.attempts(1)).toBe(c['stamp.attemptsOne']);
    expect(labels.attempts(3)).toBe(c['stamp.attemptsMany']!.replace('{{count, number}}', '3'));
    expect(labels.elapsed('1.8')).toBe(c['stamp.elapsed']!.replace('{{seconds}}', '1.8'));
    for (const r of Object.keys(REASONS) as FallbackReason[])
      expect(labels.fallback[r]).toBe(c[fallbackKey(r)]);
  });

  it('the seconds are inserted as text, not interpreted', () => {
    const i = createI18n({ navigatorLanguage: 'en' });
    const labels = buildStampLabels(i.t.bind(i));
    expect(labels.elapsed('<b>{{x}}</b>')).toContain('<b>{{x}}</b>');
  });
});
