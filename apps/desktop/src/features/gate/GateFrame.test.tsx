// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { GateFrame } from './GateFrame';
import { setLang } from './testkit';

beforeEach(async () => {
  await setLang('en');
});

describe('GateFrame', () => {
  it('is the main landmark with one h1, the cord word beside the line, and the preference keys', () => {
    const { container } = render(
      <GateFrame cord="failed" word="Not connected" title="Title here">
        <p>Body here</p>
      </GateFrame>,
    );
    expect(screen.getByRole('main')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Title here');
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(container.querySelector('[data-shape]')).toHaveAttribute('data-shape', 'cut');
    expect(screen.getAllByRole('button')).toHaveLength(2); // language, theme
  });

  it('the cord shape follows the state: waiting flows, refused is unbroken, missing is cut', () => {
    const shapes = (['waiting', 'complete', 'failed'] as const).map((cord) => {
      const { container, unmount } = render(
        <GateFrame cord={cord} word="w" title="t">
          <p>b</p>
        </GateFrame>,
      );
      const s = container.querySelector('[data-shape]')?.getAttribute('data-shape');
      unmount();
      return s;
    });
    expect(shapes).toEqual(['flowing', 'solid', 'cut']);
  });

  it('takes focus when nothing has it (a screen replaced the one that was focused), not when something does', () => {
    const first = render(
      <GateFrame cord="failed" word="w" title="t">
        <p>b</p>
      </GateFrame>,
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    first.unmount();
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    render(
      <GateFrame cord="failed" word="w" title="t">
        <p>b</p>
      </GateFrame>,
    );
    expect(other).toHaveFocus();
    other.remove();
  });

  it('draws the plug but hides it from a screen reader', () => {
    const { container } = render(
      <GateFrame cord="failed" word="w" title="t">
        <p>b</p>
      </GateFrame>,
    );
    const svgs = Array.from(container.querySelectorAll('svg:not(svg svg)'));
    expect(svgs.length).toBeGreaterThan(0);
    for (const s of svgs) expect(s.getAttribute('aria-hidden')).toBe('true');
  });
});
