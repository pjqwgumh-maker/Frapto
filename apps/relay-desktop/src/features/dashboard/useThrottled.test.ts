// SPDX-License-Identifier: Apache-2.0
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useThrottled } from './useThrottled';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('useThrottled', () => {
  it('changes at most once per interval', () => {
    const seen: number[] = [];
    const { result, rerender } = renderHook(({ v }) => useThrottled(v, 1000), {
      initialProps: { v: 0 },
    });
    seen.push(result.current);
    for (let v = 1; v <= 20; v++) {
      rerender({ v });
      act(() => void vi.advanceTimersByTime(40));
      if (seen.at(-1) !== result.current) seen.push(result.current);
    }
    // 20 changes in 800ms: the first is shown at once, the rest wait
    expect(seen.length).toBeLessThanOrEqual(2);
    act(() => void vi.advanceTimersByTime(1000));
    expect(result.current).toBe(20);
  });
});
