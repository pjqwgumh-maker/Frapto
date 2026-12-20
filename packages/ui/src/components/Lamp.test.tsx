// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Lamp, lampStates, type LampState } from './Lamp';

describe('Lamp', () => {
  it.each(lampStates)('renders a shape and a label for %s', (state) => {
    const { container } = render(<Lamp state={state} label={`label-${state}`} />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('data-shape')).toBeTruthy();
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText(`label-${state}`)).toBeInTheDocument();
  });

  it('uses a distinct shape for every state (state is never carried by color alone)', () => {
    const shapes = lampStates.map((state) => {
      const { container, unmount } = render(<Lamp state={state} label="x" />);
      const shape = container.querySelector('svg')?.getAttribute('data-shape');
      unmount();
      return shape;
    });
    expect(new Set(shapes).size).toBe(lampStates.length);
  });

  it('never conveys state by color alone: label text is always in the accessible name', () => {
    const { rerender, container } = render(<Lamp state="ok" label="Healthy" />);
    expect(container.firstElementChild).toHaveTextContent('Healthy');
    // compact hides the label visually, not from assistive technology
    rerender(<Lamp state="ok" label="Healthy" compact />);
    const label = screen.getByText('Healthy');
    expect(label).toBeInTheDocument();
    expect(label).toHaveClass('fr-sr');
    // and sighted mouse users get the word as a tooltip
    expect(screen.getByTitle('Healthy')).toHaveAttribute('data-compact', 'true');
  });

  it('requires a label (type error without)', () => {
    // @ts-expect-error label is a required prop
    render(<Lamp state={'ok' satisfies LampState} />);
  });
});
