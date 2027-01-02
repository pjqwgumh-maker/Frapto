// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Risk, riskShapeOf, type RiskLevel } from './Risk';

const LEVELS: RiskLevel[] = ['low', 'medium', 'high'];

describe('Risk', () => {
  it('each level has its own shape: circle, triangle, square', () => {
    expect(LEVELS.map(riskShapeOf)).toEqual(['circle', 'triangle', 'square']);
  });

  it('shows the word on screen beside the shape, for every level', () => {
    for (const level of LEVELS) {
      const { container, unmount } = render(<Risk level={level} label={`word ${level}`} />);
      const word = screen.getByText(`word ${level}`);
      expect(container.contains(word)).toBe(true);
      expect(word.closest('.fr-sr')).toBeNull();
      expect(word.closest('[aria-hidden="true"]')).toBeNull();
      expect(container.querySelector('.fd-risk')!.getAttribute('data-level')).toBe(level);
      unmount();
    }
  });

  it('the three levels are three different drawings, not three colours', () => {
    const drawing = (level: RiskLevel) => {
      const { container, unmount } = render(<Risk level={level} label="x" />);
      const svg = container.querySelector('svg')!;
      const d = [...svg.children].map((c) => c.tagName + (c.getAttribute('d') ?? '')).join('|');
      const shape = container.querySelector('.fd-risk')!.getAttribute('data-shape');
      unmount();
      return `${shape}:${d}`;
    };
    const drawn = LEVELS.map(drawing);
    expect(new Set(drawn).size).toBe(3);
    // Removing every colour leaves the word and the shape: nothing in the markup names a colour.
    const { container } = render(<Risk level="high" label="High" />);
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,6}|rgb\(|style=/i);
  });

  it('the shape is decoration for assistive technology; the word carries the meaning', () => {
    const { container } = render(<Risk level="medium" label="Medium" />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('focusable')).toBe('false');
    expect(container.querySelector('[role="img"]')).toBeNull();
  });

  it('a level it does not know is drawn as the highest, never as the lowest', () => {
    for (const bad of ['', 'LOW', 'critical', '__proto__', 'constructor', undefined, null, 0]) {
      const { container, unmount } = render(<Risk level={bad as unknown as RiskLevel} label="?" />);
      expect(container.querySelector('.fd-risk')!.getAttribute('data-shape'), String(bad)).toBe(
        'square',
      );
      unmount();
    }
  });
});
