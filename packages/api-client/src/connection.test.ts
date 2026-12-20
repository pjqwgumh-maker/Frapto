// SPDX-License-Identifier: Apache-2.0
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secret } from './connection';

describe('Secret', () => {
  it('is redacted in toString, JSON and inspect', () => {
    const s = new Secret('tok-abc-123');
    expect(String(s)).toBe('[redacted]');
    expect(`${s}`).toBe('[redacted]');
    expect(JSON.stringify(s)).toBe('"[redacted]"');
    expect(JSON.stringify({ token: s })).toBe('{"token":"[redacted]"}');
    expect(inspect(s)).toBe('[redacted]');
    expect(inspect({ a: { token: s } }, { depth: 5 })).not.toContain('tok-abc-123');
    expect(Object.keys(s)).toEqual([]);
    expect(s.reveal()).toBe('tok-abc-123');
  });
});
