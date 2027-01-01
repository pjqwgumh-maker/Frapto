// SPDX-License-Identifier: Apache-2.0
import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import type { HandoverFlag } from './handover';
import { HandoverFlags } from './HandoverFlags';

const FLAGS: HandoverFlag[] = [
  {
    kind: 'provider',
    provider: 'gem',
    change: 'type',
    from: 'gemini',
    to: 'anthropic',
    refs: ['keychain:gem-main'],
    host: null,
  },
  {
    kind: 'provider',
    provider: 'gem',
    change: 'type',
    from: 'gemini',
    to: 'anthropic',
    refs: [],
    host: 'https://x.example',
  },
  {
    kind: 'provider',
    provider: 'fresh',
    change: 'new',
    from: null,
    to: 'anthropic',
    refs: ['env:K'],
    host: null,
  },
  {
    kind: 'provider',
    provider: 'fresh',
    change: 'new',
    from: null,
    to: 'anthropic',
    refs: [],
    host: null,
  },
  {
    kind: 'provider',
    provider: 'gem',
    change: 'category',
    from: null,
    to: 'image',
    refs: [],
    host: null,
  },
  { kind: 'keys', provider: 'gem', removed: ['keychain:gem-main'], left: 0 },
  { kind: 'keys', provider: 'gem', removed: ['keychain:gem-main'], left: 1 },
  { kind: 'route', route: 'fast', change: 'targets', from: ['a/x', 'b/y'], to: ['c/z'] },
  { kind: 'route', route: 'extra', change: 'new', from: [], to: ['c/z'] },
  { kind: 'route', route: 'slow', change: 'category', from: [], to: ['search'] },
  { kind: 'default', slot: 'chat', from: 'fast', to: 'slow' },
  { kind: 'default', slot: 'search', from: null, to: 'slow' },
  { kind: 'alias', name: 'smart', from: 'fast', to: 'slow' },
  { kind: 'alias', name: 'new', from: null, to: 'fast' },
];

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('HandoverFlags: every kind of flag has a sentence in both languages', () => {
  for (const lang of ['en', 'ja'] as const) {
    it(`${lang}: one line each, no raw key, no "undefined", the values are in it`, async () => {
      await i18n.changeLanguage(lang);
      const { container } = render(<HandoverFlags flags={FLAGS} dropsComments={false} />);
      const items = [...container.querySelectorAll('li')].map((e) => e.textContent ?? '');
      expect(items).toHaveLength(FLAGS.length);
      for (const t of items) {
        expect(t).not.toMatch(/undefined|\{\{|config\.proposal|null/);
        expect(t.trim().length).toBeGreaterThan(8);
      }
      const all = items.join('\n');
      for (const v of ['gem', 'anthropic', 'gemini', 'keychain:gem-main', 'a/x', 'c/z', 'fast']) {
        expect(all).toContain(v);
      }
    });
  }

  it('says "not set" where there was no value before', () => {
    const { container } = render(
      <HandoverFlags
        flags={[
          { kind: 'default', slot: 'search', from: null, to: 'slow' },
          { kind: 'alias', name: 'new', from: null, to: 'fast' },
        ]}
        dropsComments={false}
      />,
    );
    const items = [...container.querySelectorAll('li')].map((e) => e.textContent);
    for (const t of items) expect(t).toContain(en['config.proposal.unset']);
  });

  it('says that a type change sends the saved keys to the other vendor, and that no keys are left', () => {
    const { container } = render(
      <HandoverFlags flags={FLAGS.slice(0, 1).concat(FLAGS[5]!)} dropsComments={false} />,
    );
    const t = container.textContent ?? '';
    expect(t).toContain('keychain:gem-main');
    expect(t).toMatch(/anthropic/);
    expect(t).toMatch(/no keys/i);
  });

  it('every new string is in both languages', () => {
    const mine = Object.keys(en).filter((k) =>
      /^config\.proposal\.(provider|keys|route|default|alias|unset|nodelete)/.test(k),
    );
    expect(mine.length).toBeGreaterThan(10);
    for (const k of mine) expect(Object.keys(ja)).toContain(k);
  });
});
