// SPDX-License-Identifier: Apache-2.0
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import { Elapsed } from './Elapsed';

const elapsed = () => document.querySelector<HTMLElement>('.fd-elapsed')!;

beforeEach(async () => {
  vi.useFakeTimers();
  await i18n.changeLanguage('en');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Elapsed', () => {
  it('elapsed time uses the injected clock and is monospace', () => {
    let clock = 10_000;
    render(<Elapsed since={10_000} now={() => clock} />);
    const el = elapsed();
    expect(el.textContent).toBe('0 s');
    expect(el.classList.contains('fr-mono')).toBe(true);
    // Real time passing means nothing by itself: the number is whatever the injected clock says.
    clock += 3_400;
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(el.textContent).toBe('3 s');
    clock += 60_000;
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(el.textContent).toBe('63 s');
  });

  it('does not move when the injected clock does not', () => {
    render(<Elapsed since={0} now={() => 5_000} />);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(elapsed().textContent).toBe('5 s');
  });

  it('never shows a negative time (a start in the future, a clock that went back)', () => {
    let clock = 1_000;
    render(<Elapsed since={5_000} now={() => clock} />);
    expect(elapsed().textContent).toBe('0 s');
    clock = -50_000;
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(elapsed().textContent).toBe('0 s');
  });

  it('a start or a clock that is not a number reads as 0', () => {
    render(<Elapsed since={Number.NaN} now={() => Number.NaN} />);
    expect(elapsed().textContent).toBe('0 s');
  });

  it('is in the language of the page', async () => {
    await i18n.changeLanguage('ja');
    render(<Elapsed since={0} now={() => 7_000} />);
    expect(elapsed().textContent).toBe('7 秒');
  });

  it('stops its timer when it leaves the screen', () => {
    const { unmount } = render(<Elapsed since={0} now={() => 0} />);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is not a live region: a screen reader is not told every second', () => {
    render(<Elapsed since={0} now={() => 0} />);
    const el = elapsed();
    expect(el.closest('[aria-live]')).toBeNull();
    expect(el.getAttribute('aria-live')).toBeNull();
    expect(el.closest('[role="status"],[role="alert"],[role="log"]')).toBeNull();
  });
});
