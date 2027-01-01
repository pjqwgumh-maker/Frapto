// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { describe, expect, it } from 'vitest';
import { MAX_NAME_CHARS, MAX_STEPS, planReplay } from './plan';
import { REASON_I18N, reasonOf, type ReasonCode } from './reasons';

type Res = Schemas['SimulateResponse'];
const res = (...attempts: Res['attempts']): Res => ({ route: 'fast', attempts });

describe('planReplay', () => {
  it('lights live attempts as "try" and finds the first one that is really sent', () => {
    const p = planReplay(
      res(
        { target: 'groq/llama', key_name: 'groq' },
        { target: 'openai/gpt-4o-mini', key_name: 'openai' },
      ),
    );
    expect(p.empty).toBe(false);
    expect(p.firstLive).toBe(0);
    expect(p.steps).toEqual([
      { index: 0, target: 'groq/llama', keyName: 'groq', visual: 'try' },
      { index: 1, target: 'openai/gpt-4o-mini', keyName: 'openai', visual: 'try' },
    ]);
  });

  it('a first attempt with an open circuit is skipped and the second one is the first live', () => {
    const p = planReplay(
      res(
        { target: 'a/x', key_name: 'a', reason: 'circuit_open' },
        { target: 'b/y', key_name: 'b' },
      ),
    );
    expect(p.steps.map((s) => s.visual)).toEqual(['skipped', 'try']);
    expect(p.steps[0]?.reason).toBe('circuit_open');
    expect(p.steps[1]).not.toHaveProperty('reason');
    expect(p.firstLive).toBe(1);
  });

  it('every attempt skipped: there is no first live one', () => {
    const p = planReplay(
      res(
        { target: 'a/x', key_name: 'a', reason: 'circuit_open' },
        { target: 'b/y', key_name: '', reason: 'all_keys_disabled' },
      ),
    );
    expect(p.firstLive).toBeUndefined();
    expect(p.empty).toBe(false);
    expect(p.steps.every((s) => s.visual === 'skipped')).toBe(true);
  });

  it('all_keys_disabled has no key: keyName is left out, not an empty string', () => {
    const p = planReplay(res({ target: 'b/y', key_name: '', reason: 'all_keys_disabled' }));
    expect(p.steps[0]).toEqual({
      index: 0,
      target: 'b/y',
      visual: 'skipped',
      reason: 'all_keys_disabled',
    });
    expect('keyName' in (p.steps[0] ?? {})).toBe(false);
  });

  it('a keyless provider (empty key_name, no reason) is a live attempt', () => {
    const p = planReplay(res({ target: 'local/m', key_name: '' }));
    expect(p.firstLive).toBe(0);
    expect(p.steps[0]?.visual).toBe('try');
  });

  it('no attempts: empty, and no first live one', () => {
    const p = planReplay(res());
    expect(p).toMatchObject({ steps: [], firstLive: undefined, empty: true });
  });

  it('an unknown reason becomes "unknown" and the raw text is kept nowhere in the plan', () => {
    const raw = '<script>alert(1)</script>';
    const p = planReplay(res({ target: 'a/x', key_name: 'a', reason: raw }));
    expect(p.steps[0]?.reason).toBe('unknown');
    expect(p.steps[0]?.visual).toBe('skipped');
    expect(JSON.stringify(p)).not.toContain('script');
    expect(p.firstLive).toBeUndefined();
  });

  it('keeps the same target twice (two keys on one target) as two steps in the server order', () => {
    const p = planReplay(res({ target: 'a/x', key_name: 'k1' }, { target: 'a/x', key_name: 'k2' }));
    expect(p.steps.map((s) => [s.index, s.target, s.keyName])).toEqual([
      [0, 'a/x', 'k1'],
      [1, 'a/x', 'k2'],
    ]);
  });

  it('a response that is not the documented shape is malformed, never "empty"', () => {
    for (const bad of [
      null,
      undefined,
      'x',
      42,
      [],
      {},
      { route: 'r' },
      { route: 'r', attempts: 'nope' },
      { route: 'r', attempts: [null] },
      { route: 'r', attempts: [{ key_name: 'k' }] },
      { route: 'r', attempts: [{ target: 5, key_name: 'k' }] },
      { route: 'r', attempts: [{ target: 'a/x', key_name: 7 }] },
      { route: 'r', attempts: [{ target: 'a/x', key_name: 'k', reason: 7 }] },
      { route: 'r', attempts: [{ target: 'a/x', key_name: 'k', reason: null }] },
    ]) {
      const p = planReplay(bad as never);
      expect(p.malformed).toBe(true);
      expect(p.empty).toBe(false);
      expect(p.steps).toEqual([]);
    }
  });

  it('caps the number of steps and says so', () => {
    const many = Array.from({ length: MAX_STEPS + 25 }, (_v, i) => ({
      target: `p${i}/m`,
      key_name: 'k',
    }));
    const p = planReplay(res(...many));
    expect(p.steps).toHaveLength(MAX_STEPS);
    expect(p.truncated).toBe(true);
    expect(planReplay(res(...many.slice(0, MAX_STEPS))).truncated).toBe(false);
  });

  it('strips exactly the control, zero-width and bidi ranges (edges included) and nothing next to them', () => {
    const gone = [
      0x0, 0x1f, 0x7f, 0x80, 0x9f, 0x61c, 0x200b, 0x200f, 0x2028, 0x202a, 0x202e, 0x2060, 0x2066,
      0x2069, 0xfeff,
    ];
    const kept = [0x20, 0x7e, 0xa0, 0x61b, 0x200a, 0x2010, 0x2027, 0x202f, 0x205f, 0x206a, 0xfefe];
    for (const c of gone) {
      const t = planReplay(res({ target: `a${String.fromCharCode(c)}b`, key_name: '' })).steps[0]
        ?.target;
      expect(t, `U+${c.toString(16)} should go`).toBe('ab');
    }
    for (const c of kept) {
      const t = planReplay(res({ target: `a${String.fromCharCode(c)}b`, key_name: '' })).steps[0]
        ?.target;
      expect(t, `U+${c.toString(16)} should stay`).toBe(`a${String.fromCharCode(c)}b`);
    }
  });

  it('an empty reason string means "no reason" (a live attempt), not an unknown one', () => {
    const p = planReplay(res({ target: 'a/x', key_name: 'k', reason: '' }));
    expect(p.steps[0]).toEqual({ index: 0, target: 'a/x', keyName: 'k', visual: 'try' });
    expect(p.firstLive).toBe(0);
  });

  it('a target that is nothing but control characters is malformed, not a blank step', () => {
    expect(planReplay(res({ target: '\u0007\u202E', key_name: 'k' })).malformed).toBe(true);
  });

  it('a name of exactly the limit is kept whole; one more is cut', () => {
    const exact = 'y'.repeat(MAX_NAME_CHARS);
    expect(planReplay(res({ target: exact, key_name: '' })).steps[0]?.target).toBe(exact);
    const over = planReplay(res({ target: `${exact}y`, key_name: '' })).steps[0]?.target;
    expect(over).toBe(`${exact}…`);
  });

  it('a cut never leaves half of a surrogate pair', () => {
    const t = `${'z'.repeat(MAX_NAME_CHARS - 1)}\u{1F600}tail`;
    const out = planReplay(res({ target: t, key_name: '' })).steps[0]?.target ?? '';
    expect(out).toBe(`${'z'.repeat(MAX_NAME_CHARS - 1)}…`);
    expect(() => encodeURIComponent(out)).not.toThrow();
  });

  it('reads own properties only: a field that sits on the prototype does not count', () => {
    const attempt = Object.create({ target: 'inherited/x', key_name: 'k' }) as never;
    expect(planReplay(res(attempt)).malformed).toBe(true);
    const inheritedList = Object.create({ attempts: [] }) as never;
    expect(planReplay(inheritedList).malformed).toBe(true);
  });

  it('caps long names and strips control and bidi characters from what it keeps', () => {
    const long = 'x'.repeat(MAX_NAME_CHARS + 50);
    const p = planReplay(
      res({ target: `a/\u202Em\u0007\u001b[31m${long}`, key_name: 'k\u2066ey\n' }),
    );
    const s = p.steps[0];
    expect(s?.target.length).toBeLessThanOrEqual(MAX_NAME_CHARS + 1);
    expect(s?.target.endsWith('…')).toBe(true);
    expect(s?.target).not.toMatch(/[\u0000-\u001f\u202a-\u202e]/);
    expect(s?.keyName).toBe('key');
  });

  it('does not read fields it does not know (a body or secret on an attempt is dropped)', () => {
    const p = planReplay(
      res({ target: 'a/x', key_name: 'k', api_key: 'sk-abc', body: 'secret' } as never),
    );
    expect(JSON.stringify(p)).not.toContain('sk-abc');
    expect(JSON.stringify(p)).not.toContain('secret');
  });

  it('is pure: the same input gives equal output and the input is not changed', () => {
    const input = res({ target: 'a/x', key_name: 'k', reason: 'circuit_open' });
    const before = JSON.stringify(input);
    expect(planReplay(input)).toEqual(planReplay(input));
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('reasonOf', () => {
  it('maps the reasons the relay sends to the closed set', () => {
    expect(reasonOf('circuit_open')).toBe('circuit_open');
    expect(reasonOf('all_keys_disabled')).toBe('all_keys_disabled');
    expect(reasonOf('no_available_key')).toBe('no_available_key');
  });
  it('anything else, including inherited names and non-strings, is unknown', () => {
    for (const v of [
      '',
      'CIRCUIT_OPEN',
      ' circuit_open',
      '__proto__',
      'constructor',
      'toString',
      3,
      {},
      null,
    ]) {
      expect(reasonOf(v)).toBe('unknown');
    }
  });
  it('every code has a translation key and only those', () => {
    const codes: ReasonCode[] = [
      'circuit_open',
      'all_keys_disabled',
      'no_available_key',
      'cooling_down',
      'budget_exceeded',
      'unknown',
    ];
    expect(Object.keys(REASON_I18N).sort()).toEqual([...codes].sort());
  });
});
