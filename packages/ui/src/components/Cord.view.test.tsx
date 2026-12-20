// SPDX-License-Identifier: Apache-2.0
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Cord } from './Cord';

const from = { x: 0, y: 0 };
const to = { x: 100, y: 40 };

describe('Cord', () => {
  it('resting cords are dashed', () => {
    const { container } = render(
      <svg>
        <Cord from={from} to={to} state="resting" />
      </svg>,
    );
    expect(container.querySelector('path.fr-cord__line')?.getAttribute('stroke-dasharray')).toBe(
      '6 5',
    );
  });

  it('active and idle cords are solid, and the label becomes the accessible title', () => {
    const { container } = render(
      <svg>
        <Cord from={from} to={to} state="active" label="gpt to groq" />
      </svg>,
    );
    expect(container.querySelector('path.fr-cord__line')?.getAttribute('stroke-dasharray')).toBe(
      null,
    );
    expect(container.querySelector('title')?.textContent).toBe('gpt to groq');
    expect(container.querySelector('g')).toHaveAttribute('data-state', 'active');
  });
});
