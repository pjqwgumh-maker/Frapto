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
    expect([...shapes].sort()).toEqual(['cut', 'flowing', 'solid', 'unknown']);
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
});
