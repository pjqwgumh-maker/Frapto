// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createAnnouncer, useDedupedLive, __setAnnouncerForTest } from './announcer';

describe('createAnnouncer', () => {
  it('does not announce the same summary twice within the window', () => {
    let t = 1000;
    const a = createAnnouncer({ now: () => t, windowMs: 1000 });
    expect(a.claim('3 new', 'x')).toBe(true);
    t += 999;
    expect(a.claim('3 new', 'y')).toBe(false);
    t += 1;
    expect(a.claim('3 new', 'y')).toBe(true);
  });

  it('lets the same owner repeat itself and different sentences through', () => {
    const a = createAnnouncer({ now: () => 5, windowMs: 1000 });
    expect(a.claim('a', 'x')).toBe(true);
    expect(a.claim('a', 'x')).toBe(true);
    expect(a.claim('b', 'y')).toBe(true);
  });
});

function Region({ id, text }: { id: string; text: string }) {
  return <p data-testid={id}>{useDedupedLive(text)}</p>;
}

describe('useDedupedLive', () => {
  it('two regions with the same sentence speak once', () => {
    __setAnnouncerForTest(createAnnouncer({ now: () => 10, windowMs: 1000 }));
    render(
      <>
        <Region id="one" text="Failed 1" />
        <Region id="two" text="Failed 1" />
      </>,
    );
    expect(screen.getByTestId('one')).toHaveTextContent('Failed 1');
    expect(screen.getByTestId('two')).toBeEmptyDOMElement();
  });
});

describe('the production announcer', () => {
  it('uses a real window: the same sentence from a second region is held back', () => {
    // the default clock and window, as the app runs: nothing injected
    const real = createAnnouncer();
    expect(real.claim('Failed 1', 'a')).toBe(true);
    expect(real.claim('Failed 1', 'b')).toBe(false);
  });

  it('a region repeating itself does not open a gap for the other region', () => {
    let t = 0;
    const a = createAnnouncer({ now: () => t, windowMs: 1000 });
    expect(a.claim('s', 'A')).toBe(true);
    t = 500;
    expect(a.claim('s', 'B')).toBe(false);
    t = 900;
    expect(a.claim('s', 'A')).toBe(true);
    t = 1100; // 200ms after A spoke it again
    expect(a.claim('s', 'B')).toBe(false);
  });
});
