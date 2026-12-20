// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { cordPath } from './Cord';

function parse(d: string): number[] {
  return (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
}

describe('cordPath', () => {
  it('starts at from and ends at to with horizontal tangents', () => {
    const d = cordPath({ x: 10, y: 20 }, { x: 210, y: 140 });
    expect(d.startsWith('M')).toBe(true);
    const [mx, my, c1x, c1y, c2x, c2y, ex, ey] = parse(d) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    expect([mx, my]).toEqual([10, 20]);
    expect([ex, ey]).toEqual([210, 140]);
    // horizontal tangent: the control points share y with their end point
    expect(c1y).toBe(20);
    expect(c2y).toBe(140);
    expect(c1x).toBeGreaterThan(10);
    expect(c2x).toBeLessThan(210);
  });

  it('is stable for equal x (no NaN)', () => {
    const d = cordPath({ x: 50, y: 0 }, { x: 50, y: 80 });
    expect(d).not.toMatch(/NaN|Infinity/);
    expect(parse(d)).toHaveLength(8);
    expect(cordPath({ x: 50, y: 0 }, { x: 50, y: 80 })).toBe(d);
  });
});
