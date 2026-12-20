// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { Patchbay } from './Patchbay';
import { many, mkHealth, mkRoute, stubLayout, th, type RouteT } from './testkit';

let restore: () => void;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  restore = stubLayout();
});
afterEach(() => {
  restore();
  vi.unstubAllGlobals();
});

function pb(
  routes: RouteT[],
  o: {
    selected?: string;
    health?: Schemas['RouteHealth'][];
    warnings?: Schemas['Problem'][];
    stale?: boolean;
  } = {},
) {
  return render(
    <Patchbay
      routes={routes}
      selected={o.selected ?? routes[0]?.name ?? ''}
      onSelect={() => undefined}
      health={o.health ?? mkHealth(routes)}
      warnings={o.warnings ?? []}
      stale={o.stale ?? false}
    />,
  );
}

const jack = (name: RegExp | string) => screen.getByRole('listitem', { name });

describe('Patchbay', () => {
  const rs = [
    mkRoute('main', ['groq/llama', 'gemini/flash', 'claude/haiku']),
    mkRoute('fast', ['groq/llama']),
  ];

  it('renders an inlet per route and a jack per target with order numbers', () => {
    pb(rs);
    expect(screen.getAllByRole('button', { name: /main|fast/ })).toHaveLength(2);
    // three own targets; groq/llama is shared with `fast` and still one jack
    expect(screen.getAllByRole('listitem', { name: /\w\/\w/ })).toHaveLength(3);
  });

  it('exposes the order as text (1., 2., 3.) not only by cord position', () => {
    pb(rs);
    expect(within(jack(/groq\/llama/)).getByText('1.')).toBeInTheDocument();
    expect(within(jack(/gemini\/flash/)).getByText('2.')).toBeInTheDocument();
    expect(within(jack(/claude\/haiku/)).getByText('3.')).toBeInTheDocument();
  });

  it('every jack has an accessible name: order, provider/model, state label', () => {
    pb(rs);
    expect(jack('1. groq/llama, Healthy')).toBeInTheDocument();
    expect(jack('2. gemini/flash, Healthy')).toBeInTheDocument();
  });

  it('resting (open breaker) targets render a dashed cord and the cooling lamp with label', () => {
    const health = mkHealth(rs, {
      'gemini/flash': { breaker: 'open', open_until: '2026-12-20T10:03:00Z' },
    });
    const { container } = pb(rs, { health });
    const j = jack(/gemini\/flash/);
    expect(within(j).getByText('Cooling down')).toBeInTheDocument();
    expect(j.querySelector('.fr-lamp[data-state="cooling"] [data-shape="half"]')).not.toBeNull();
    const resting = container.querySelectorAll(
      '[data-route-cords="main"] .fr-cord[data-state="resting"]',
    );
    expect(resting).toHaveLength(1);
    expect(
      resting[0]?.querySelector('.fr-cord__line')?.getAttribute('stroke-dasharray'),
    ).toBeTruthy();
  });

  it('shows the time a resting target is tried again', () => {
    const health = mkHealth(rs, {
      'gemini/flash': { breaker: 'open', open_until: '2026-12-20T10:03:00Z' },
    });
    pb(rs, { health });
    expect(within(jack(/gemini\/flash/)).getByText(/Tried again at/)).toBeInTheDocument();
  });

  it('shows warnings next to the target', () => {
    pb(rs, {
      warnings: [
        {
          path: 'routes[0].targets[1].max_daily_usd',
          message: 'cap is not enforced for chat',
          severity: 'warning',
        },
      ],
    });
    expect(
      within(jack(/gemini\/flash/)).getByText(/cap is not enforced for chat/),
    ).toBeInTheDocument();
    expect(within(jack(/groq\/llama/)).queryByText(/not enforced/)).toBeNull();
  });

  it('shows the daily cap and the usable key count', () => {
    const r = [
      mkRoute('s', [], { category: 'search', targets: [{ model: 'o/img', max_daily_usd: 2 }] }),
    ];
    pb(r, {
      health: [
        {
          name: 's',
          category: 'search',
          targets: [th('o/img', { keys_available: 1, keys_total: 3 })],
        },
      ],
    });
    const j = jack(/o\/img/);
    expect(within(j).getByText(/\$2/)).toBeInTheDocument();
    expect(within(j).getByText(/1 of 3 keys/)).toBeInTheDocument();
  });

  it('draws one cord per link, the selected route on top and active', () => {
    const { container } = pb(rs);
    const own = container.querySelectorAll('[data-route-cords="main"] .fr-cord');
    expect(own).toHaveLength(3);
    own.forEach((c) => expect(c.getAttribute('data-state')).toBe('active'));
    const other = container.querySelectorAll('[data-route-cords="fast"] .fr-cord');
    expect(other).toHaveLength(1);
    expect(other[0]?.getAttribute('data-state')).toBe('idle');
    expect(container.querySelector('[data-route-cords="fast"]')?.getAttribute('data-dim')).toBe(
      'true',
    );
    expect(
      container.querySelector('[data-route-cords="main"]')?.getAttribute('data-dim'),
    ).toBeNull();
  });

  it('is aria-hidden: the cord layer carries no information the list does not', () => {
    const { container } = pb(rs);
    expect(container.querySelector('svg.pb-cords')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('puts the cord labels (order tags) only on the selected route', () => {
    const { container } = pb(rs);
    expect(container.querySelectorAll('[data-route-cords="main"] .pb-tag')).toHaveLength(3);
    expect(container.querySelectorAll('[data-route-cords="fast"] .pb-tag')).toHaveLength(0);
  });

  it('draws every number tag after every cord so no cord runs over a number', () => {
    const { container } = pb(rs);
    const kids = [...(container.querySelector('[data-route-cords="main"]')?.children ?? [])];
    const lastCord = kids.map((k) => k.classList.contains('pb-tag')).lastIndexOf(false);
    const firstTag = kids.findIndex((k) => k.classList.contains('pb-tag'));
    expect(firstTag).toBeGreaterThan(lastCord);
  });

  it('30 targets render without throwing and every one has a jack', () => {
    const big = [mkRoute('big', many(30)), mkRoute('other', many(10).reverse())];
    const { container } = pb(big);
    expect(container.querySelectorAll('.pb-jack')).toHaveLength(30);
    expect(container.querySelectorAll('[data-route-cords="big"] .fr-cord')).toHaveLength(30);
    expect(container.querySelectorAll('[data-route-cords="other"] .fr-cord')).toHaveLength(10);
  });

  it('a route without targets shows an inlet and says so', () => {
    pb([mkRoute('lonely', [])]);
    expect(screen.getByRole('button', { name: /lonely/ })).toBeInTheDocument();
    expect(screen.getByText('This route has no targets yet.')).toBeInTheDocument();
  });

  it('duplicate targets in one route get one jack and both numbers', () => {
    const { container } = pb([mkRoute('d', ['x/1', 'y/2', 'x/1'])]);
    expect(container.querySelectorAll('.pb-jack')).toHaveLength(2);
    expect(within(jack(/x\/1/)).getByText('1., 3.')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-route-cords="d"] .fr-cord')).toHaveLength(3);
  });

  it('marks itself stale when the connection is lost', () => {
    const { container } = pb(rs, { stale: true });
    expect(container.querySelector('.pb')?.getAttribute('data-stale')).toBe('true');
    expect(screen.getByText('Showing the last known state.')).toBeInTheDocument();
  });

  it('a target with no health entry is "not checked", never healthy', () => {
    pb(rs, { health: [] });
    expect(within(jack(/gemini\/flash/)).getByText('Not checked yet')).toBeInTheDocument();
  });

  it('respects prefers-reduced-motion for cord draw-in', () => {
    const mm = (matches: boolean) =>
      vi.fn(() => ({ matches, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal('matchMedia', mm(true));
    const a = pb(rs);
    expect(a.container.querySelector('[data-route-cords="main"]')?.hasAttribute('data-draw')).toBe(
      false,
    );
    a.unmount();
    vi.stubGlobal('matchMedia', mm(false));
    const b = pb(rs);
    expect(b.container.querySelector('[data-route-cords="main"]')?.getAttribute('data-draw')).toBe(
      'true',
    );
  });

  it('long model names truncate with a title and keep the full name for assistive technology', () => {
    const long =
      'a-provider-with-a-very-long-id/a-model-name-that-goes-on-and-on-and-on-and-on-for-too-long-v2-2026-12';
    pb([mkRoute('main', [long])]);
    const j = screen.getByRole('listitem', { name: new RegExp(long) });
    expect(j.querySelector('.pb-jack__name')?.getAttribute('title')).toBe(long);
  });
});
