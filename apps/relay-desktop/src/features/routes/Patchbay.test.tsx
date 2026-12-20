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
    providers?: Schemas['ProviderHealth'][];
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
      providers={o.providers ?? []}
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
    expect(jack('1. groq/llama Healthy')).toBeInTheDocument();
    expect(jack('2. gemini/flash Healthy')).toBeInTheDocument();
  });

  it('resting (open breaker) targets render a dashed cord and the cooling lamp with label', () => {
    const health = mkHealth(rs, {
      'gemini/flash': { breaker: 'open', open_until: '2026-12-20T10:03:00Z' },
    });
    const { container } = pb(rs, { health });
    const j = jack(/gemini\/flash/);
    expect(within(j).getByText('Resting, breaker open')).toBeInTheDocument();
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

  it('shows warnings next to the target of the selected route, labelled as the relay is speaking', () => {
    const warnings: Schemas['Problem'][] = [
      {
        path: 'routes[0].targets[1].max_daily_usd',
        message: 'something odd here',
        severity: 'warning',
      },
    ];
    const { unmount } = pb(rs, { warnings });
    const j = jack(/gemini\/flash/);
    expect(within(j).getByText('something odd here')).toBeInTheDocument();
    expect(within(j).getByText('Relay says:')).toBeInTheDocument();
    expect(within(jack(/groq\/llama/)).queryByText(/something odd/)).toBeNull();
    unmount();
    // the same target in another route is not the one the warning names
    pb(rs, { warnings, selected: 'fast' });
    expect(screen.queryByText('something odd here')).toBeNull();
  });

  it('shows the known chat-cap warning in the UI language', () => {
    pb(rs, {
      warnings: [
        {
          path: 'routes[0].targets[1].max_daily_usd',
          message: 'max_daily_usd is not enforced for chat routes yet.',
          severity: 'warning',
        },
      ],
    });
    expect(
      screen.getByText('The daily cap is not enforced for chat routes yet.'),
    ).toBeInTheDocument();
  });

  it('the facts and warnings are reachable: the item is described by them, not replaced by a label', () => {
    pb(rs, {
      health: mkHealth(rs, {
        'gemini/flash': { breaker: 'open', open_until: '2026-12-20T10:03:00Z', keys_total: 2 },
      }),
      warnings: [
        {
          path: 'routes[0].targets[1].max_daily_usd',
          message: 'something odd here',
          severity: 'warning',
        },
      ],
    });
    const j = jack(/gemini\/flash/);
    expect(j).not.toHaveAttribute('aria-label');
    expect(j).toHaveAccessibleName('2. gemini/flash Resting, breaker open');
    const description = j
      .getAttribute('aria-describedby')!
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent)
      .join(' ');
    expect(description).toMatch(/keys usable/);
    expect(description).toMatch(/Tried again at/);
    expect(description).toMatch(/something odd here/);
    // and the same text is still plain content of the item
    expect(within(j).getByText(/Tried again at/)).toBeInTheDocument();
  });

  describe('says what is actually wrong with a target', () => {
    const key = (state: Schemas['KeyState']) =>
      ({
        id: state,
        name: state,
        scheme: 'keychain',
        state,
        failures: 0,
        disabled: state === 'disabled',
      }) as Schemas['KeyHealth'];
    const one = [mkRoute('r', ['p/m'])];
    const provider = (keys: Schemas['KeyHealth'][]): Schemas['ProviderHealth'][] => [
      { id: 'p', type: 'openai', category: 'chat', status: 'down', keys },
    ];
    const rows: [string, Schemas['TargetHealth'], Schemas['KeyHealth'][], string, string][] = [
      [
        'no key attached',
        th('p/m', { keys_available: 0, keys_total: 0 }),
        [],
        'No key attached',
        'bang',
      ],
      [
        'all disabled',
        th('p/m', { keys_available: 0, keys_total: 2 }),
        [key('disabled'), key('disabled')],
        'All keys turned off',
        'ring',
      ],
      [
        'all rejected',
        th('p/m', { keys_available: 0, keys_total: 2 }),
        [key('invalid'), key('invalid')],
        'All keys rejected',
        'cross',
      ],
      [
        'all cooling',
        th('p/m', { keys_available: 0, keys_total: 2 }),
        [key('cooling'), key('cooling')],
        'All keys cooling down',
        'half',
      ],
      [
        'mixed',
        th('p/m', { keys_available: 0, keys_total: 2 }),
        [key('cooling'), key('invalid')],
        'No usable key',
        'bang',
      ],
      ['breaker', th('p/m', { breaker: 'open' }), [key('ok')], 'Resting, breaker open', 'half'],
    ];
    it.each(rows)('%s', (_n, target, keys, label, shape) => {
      const { container } = pb(one, {
        health: [{ name: 'r', category: 'chat', targets: [target] }],
        providers: provider(keys),
      });
      const j = jack(/p\/m/);
      expect(within(j).getByText(label)).toBeInTheDocument();
      expect(j.querySelector(`[data-shape="${shape}"]`)).not.toBeNull();
      // never claims the relay cannot be reached, or that someone turned keys off, unless true
      if (label !== 'All keys turned off') expect(screen.queryByText('Turned off')).toBeNull();
      expect(screen.queryByText('Unreachable')).toBeNull();
      // every non-ready target is a resting cord
      expect(container.querySelectorAll('.fr-cord[data-state="resting"]')).toHaveLength(1);
    });
  });

  it('a target no cord of the selected route reaches has no plate and no blank plate column', () => {
    pb(rs);
    const other = screen.getByText('gemini/flash').closest('li');
    expect(other).not.toBeNull();
    const fast = pb([mkRoute('a', ['x/1']), mkRoute('b', ['y/2'])]);
    const used = fast.container.querySelectorAll('.pb-jack[data-used="false"]');
    expect(used).toHaveLength(1);
    expect(used[0]?.querySelector('.pb-jack__plate')).toBeNull();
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
