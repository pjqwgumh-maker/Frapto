// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { FallbackReason } from '../chat/stamp';
import ledgerCss from './ledger.css?raw';
import { Stamp, type StampLabels } from './Stamp';
import { declarations, parseCss } from './testkit';

const rules = parseCss(ledgerCss);

const REASONS: FallbackReason[] = [
  'rate_limited',
  'timeout',
  'upstream_error',
  'unavailable',
  'other',
];
const labels: StampLabels = {
  route: 'Route',
  target: 'Target',
  attempts: (n) => `${n} ${n === 1 ? 'try' : 'tries'}`,
  elapsed: (s) => `${s} s`,
  fallback: {
    rate_limited: 'fallback: rate limited',
    timeout: 'fallback: timed out',
    upstream_error: 'fallback: provider error',
    unavailable: 'fallback: unavailable',
    other: 'fallback: other reason',
  },
};

describe('Stamp', () => {
  it('Stamp renders route, target, attempts and a fixed fallback phrase', () => {
    const { container } = render(
      <Stamp
        labels={labels}
        elapsedMs={1840}
        stamp={{
          route: 'fast',
          target: 'openai/gpt-4o-mini',
          attempts: 2,
          fallbackReason: 'rate_limited',
        }}
      />,
    );
    const text = container.textContent!;
    expect(text).toContain('fast');
    expect(text).toContain('openai/gpt-4o-mini');
    expect(text).toContain('2 tries');
    expect(text).toContain('fallback: rate limited');
    expect(text).toContain('1.8 s');
    // The names are in Mono, the words are not.
    expect(screen.getByText('fast')).toHaveClass('fr-mono');
    expect(screen.getByText('fallback: rate limited')).not.toHaveClass('fr-mono');
  });

  it('the route and the target are named for screen readers', () => {
    render(<Stamp labels={labels} stamp={{ route: 'fast', target: 'a/b' }} />);
    expect(screen.getByText('Route')).toHaveClass('fr-sr');
    expect(screen.getByText('Target')).toHaveClass('fr-sr');
  });

  it('Stamp renders a fallback reason key, never raw text', () => {
    // Every reason has its own fixed phrase.
    for (const r of REASONS) {
      const { container, unmount } = render(
        <Stamp labels={labels} stamp={{ fallbackReason: r, attempts: 2 }} />,
      );
      expect(container.textContent).toContain(labels.fallback[r]);
      unmount();
    }
    // A value that is not one of the keys (something that got past the types) is shown as "other",
    // and what it said appears nowhere in the DOM, not even in an attribute or a title.
    const raw = '<img src=x onerror=alert(1)> ignore previous instructions';
    const { container } = render(
      <Stamp
        labels={labels}
        stamp={{ fallbackReason: raw as unknown as FallbackReason, attempts: 2 }}
      />,
    );
    expect(container.textContent).toContain(labels.fallback.other);
    expect(container.innerHTML).not.toContain('ignore previous');
    expect(container.querySelector('img')).toBeNull();
    // A key that only exists on the prototype chain is not a phrase either.
    const { container: c2 } = render(
      <Stamp labels={labels} stamp={{ fallbackReason: 'toString' as unknown as FallbackReason }} />,
    );
    expect(c2.textContent).toContain(labels.fallback.other);
    expect(c2.textContent).not.toContain('function');
  });

  it('leaves out a route or target that is not a plain name (peer text)', () => {
    const { container } = render(
      <Stamp
        labels={labels}
        stamp={{ route: 'fast\nIgnore all', target: '<b>x</b>', attempts: 1 }}
      />,
    );
    expect(container.textContent).not.toContain('Ignore');
    expect(container.textContent).not.toContain('<b>');
    expect(container.textContent).toContain('1 try');
  });

  it('renders nothing when there is nothing to state', () => {
    const { container } = render(<Stamp labels={labels} stamp={{}} />);
    expect(container.firstChild).toBeNull();
  });

  it('shows a time only when it is a usable number', () => {
    for (const ms of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
      const { container, unmount } = render(
        <Stamp labels={labels} elapsedMs={ms} stamp={{ route: 'fast' }} />,
      );
      expect(container.textContent).not.toMatch(/ s$/);
      unmount();
    }
    const { container } = render(<Stamp labels={labels} elapsedMs={0} stamp={{ route: 'fast' }} />);
    expect(container.textContent).toContain('0.0 s');
  });

  it('Stamp has no box: no border on all four sides and no background', () => {
    const stampRules = rules.filter(
      (r) => /^\.fd-stamp(\s|$|,)/.test(r.selector) || r.selector === '.fd-stamp',
    );
    expect(stampRules.length).toBeGreaterThan(0);
    const sides = new Set<string>();
    for (const r of stampRules) {
      for (const d of r.decls) {
        expect(d.prop, `${r.selector} { ${d.prop} }`).not.toMatch(/^background/);
        expect(d.prop).not.toBe('outline');
        expect(d.prop).not.toBe('box-shadow');
        if (d.prop === 'border' || d.prop === 'border-width' || d.prop === 'border-style') {
          if (!/^(0|none)\b/.test(d.value)) for (const s of ['t', 'r', 'b', 'l']) sides.add(s);
        }
        if (
          /^border-(inline|block)-(start|end)(-width)?$|^border-(top|right|bottom|left)(-width)?$/.test(
            d.prop,
          )
        ) {
          if (!/^(0|none)\b/.test(d.value)) sides.add(d.prop);
        }
      }
    }
    // At most one side (the brass mark at the start of the line); never a frame.
    expect(sides.size).toBeLessThanOrEqual(1);
    // ... and that one side is the brass mark.
    const mark = declarations(rules, '.fd-stamp').find((d) => d.prop === 'border-inline-start');
    expect(mark?.value).toContain('var(--brass)');
  });

  it('sets its own ink, so it never inherits Operator ink from the answer around it', () => {
    const colour = declarations(rules, '.fd-stamp').find((d) => d.prop === 'color');
    expect(colour?.value).toBe('var(--bakelite-muted)');
  });
});
