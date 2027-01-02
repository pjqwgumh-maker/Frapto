// SPDX-License-Identifier: Apache-2.0
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Gallery, GALLERY_MARK } from './Gallery';

describe('Gallery', () => {
  it.each(['en', 'ja'] as const)('shows every cord shape with its word (%s)', (lang) => {
    const { container } = render(<Gallery lang={lang} />);
    const shapes = new Set(
      [...container.querySelectorAll('.fd-cord')].map((c) => (c as HTMLElement).dataset['shape']),
    );
    expect([...shapes].sort()).toEqual(['cut', 'flowing', 'held', 'returned', 'solid', 'unknown']);
    for (const cord of container.querySelectorAll('.fd-cord')) {
      expect(cord.querySelector('.fd-cord__word')?.textContent?.trim().length).toBeGreaterThan(0);
    }
    expect(container.querySelector('main')?.getAttribute('data-gallery')).toBe(GALLERY_MARK);
    expect(container.querySelector('main')?.getAttribute('lang')).toBe(lang);
  });

  it('the live answer is cut by the disconnect key and can be started again', async () => {
    const user = userEvent.setup();
    const { container } = render(<Gallery lang="en" />);
    const live = () => within(container.querySelectorAll<HTMLElement>('.fd-entry')[5]!);
    expect(live().getByText('Answering')).toBeInTheDocument();
    await user.click(
      screen.getAllByRole('button', { name: /^Disconnect\. Stops waiting only/ })[0]!,
    );
    expect(live().getByText('Stopped')).toBeInTheDocument();
    expect(
      container
        .querySelectorAll('.fd-entry')[5]!
        .querySelector('.fd-cord')!
        .getAttribute('data-shape'),
    ).toBe('cut');
    // The same place now holds the send key again.
    await user.click(screen.getAllByRole('button', { name: 'Send' })[0]!);
    expect(live().getByText('Answering')).toBeInTheDocument();
  });

  it.each(['en', 'ja'] as const)(
    'shows every slip state, risk level and diff kind (%s)',
    (lang) => {
      const { container } = render(<Gallery lang={lang} />);
      const states = new Set(
        [...container.querySelectorAll('.fd-slip')].map((e) => e.getAttribute('data-state')),
      );
      expect([...states].sort()).toEqual(['approved', 'cancelled', 'pending', 'rejected']);
      const shapes = new Set(
        [...container.querySelectorAll('.fd-risk')].map((e) => e.getAttribute('data-shape')),
      );
      expect([...shapes].sort()).toEqual(['circle', 'square', 'triangle']);
      const kinds = new Set(
        [...container.querySelectorAll('.fd-patch__row')].map((e) => e.getAttribute('data-kind')),
      );
      expect([...kinds].sort()).toEqual(['add', 'ctx', 'del', 'meta']);
    },
  );

  it('the live slip answers Allow, shows it on the cord, and can be put back', async () => {
    const user = userEvent.setup();
    const { container } = render(<Gallery lang="en" />);
    const work = () => within(container.querySelector<HTMLElement>('[data-specimen="work"]')!);
    expect(
      work().getByText('Waiting for your answer', { selector: '.fd-cord__word' }),
    ).toBeInTheDocument();
    await user.click(work().getByRole('button', { name: 'Allow' }));
    expect(work().getByText('Allowed')).toBeInTheDocument();
    expect(work().queryByRole('button', { name: 'Allow' })).toBeNull();
    await user.click(work().getByRole('button', { name: 'Put the slip back' }));
    expect(work().getByRole('button', { name: 'Reject' })).toBeInTheDocument();
    await user.click(work().getByRole('button', { name: 'Reject' }));
    expect(work().getAllByText('Rejected').length).toBeGreaterThan(1); // the slip and the cord
  });

  it('hostile text in the specimens is text: no element, link, handler or reversing surprise', () => {
    const { container } = render(<Gallery lang="en" />);
    const hostile = container.querySelector('[data-specimen="hostile"]')!;
    expect(hostile.querySelector('script, img, a, b, [onerror], [href]')).toBeNull();
    expect(hostile.textContent).toContain('<script>alert(document.cookie)</script>');
    expect(hostile.textContent).toContain('javascript:alert(1)');
    const long = [...hostile.querySelectorAll('.fd-patch__text')].find((e) =>
      e.textContent!.includes('abcdefghij'.repeat(60)),
    );
    expect(long).toBeDefined();
    // Nothing anywhere on the page is a link or an embedded thing.
    expect(container.querySelector('a, iframe, object, embed, form, script')).toBeNull();
  });

  it.each(['en', 'ja'] as const)(
    'has no accessibility rule broken that a DOM alone can show (%s)',
    async (lang) => {
      const { container } = render(<Gallery lang={lang} />);
      const axe = (await import('axe-core')).default;
      const res = await axe.run(container, {
        // Colour and layout are judged in a browser (e2e/tests/parts.spec.ts); a DOM alone cannot.
        rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
        runOnly: {
          type: 'tag',
          values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
        },
      });
      expect(
        res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
      ).toEqual([]);
    },
  );
});
