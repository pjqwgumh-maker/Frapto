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

  it('when one gate turns into the next, focus moves to the title if the key that had it is now disabled, and stays if it is usable', () => {
    const tree = (title: string, disabled: boolean) => (
      <GateFrame
        cord="waiting"
        word="w"
        title={title}
        actions={
          <>
            <button disabled={disabled}>Start</button>
          </>
        }
      >
        <p>b</p>
      </GateFrame>
    );
    const view = render(tree('Relay is not running', false));
    const key = screen.getByRole('button', { name: 'Start' });
    key.focus();
    expect(key).toHaveFocus();
    // Still usable: the person's place is kept, even though the title changed.
    view.rerender(tree('Starting Relay', false));
    expect(key).toHaveFocus();
    // Pressed and now disabled: the title takes focus.
    view.rerender(tree('Relay is not running', false));
    key.focus();
    view.rerender(tree('Starting Relay again', true));
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    // The same title again asks nothing.
    const h1 = screen.getByRole('heading', { level: 1 });
    h1.blur();
    view.rerender(tree('Starting Relay again', true));
    expect(h1).not.toHaveFocus();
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
