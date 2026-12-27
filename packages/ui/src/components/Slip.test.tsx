// SPDX-License-Identifier: Apache-2.0
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Provenance } from './Provenance';
import { Slip } from './Slip';

describe('Provenance', () => {
  it('is a diamond plus the word, never colour alone', () => {
    const { container } = render(<Provenance label="Assistant" />);
    expect(screen.getByText('Assistant')).toBeVisible();
    const svg = container.querySelector('svg');
    expect(svg?.getAttribute('data-shape')).toBe('diamond');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('Slip', () => {
  it('always renders the diamond stamp and the word, for both speakers', () => {
    for (const speaker of ['assistant', 'proposal'] as const) {
      const { container, unmount } = render(
        <Slip speaker={speaker} label="Assistant">
          body
        </Slip>,
      );
      expect(container.querySelector('svg[data-shape="diamond"]')).not.toBeNull();
      expect(within(container).getByText('Assistant')).toBeVisible();
      unmount();
    }
  });

  it('exposes the speaker through an accessible name', () => {
    render(
      <Slip speaker="assistant" label="Assistant">
        This route falls back to openai.
      </Slip>,
    );
    const slip = screen.getByRole('article', { name: 'Assistant' });
    expect(slip).toHaveAttribute('data-speaker', 'assistant');
    expect(slip).toHaveTextContent('This route falls back to openai.');
  });

  it('keeps the proposal variant distinguishable in the DOM', () => {
    render(
      <Slip speaker="proposal" label="Proposal">
        x
      </Slip>,
    );
    expect(screen.getByRole('article', { name: 'Proposal' })).toHaveAttribute(
      'data-speaker',
      'proposal',
    );
  });

  it('renders children as text nodes only (a hostile string stays inert)', () => {
    const { container } = render(
      <Slip speaker="assistant" label="Assistant">
        {'<img src=x onerror=alert(1)>'}
      </Slip>,
    );
    expect(container.querySelector('img')).toBeNull();
  });
});
