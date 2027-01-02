// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Key } from './Key';

describe('Key', () => {
  it('Key switches label and glyph between send and disconnect', () => {
    const { rerender, container } = render(
      <Key kind="send" label="Send" onPress={() => undefined} />,
    );
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    expect(container.querySelector('[data-glyph]')!.getAttribute('data-glyph')).toBe('return');
    expect(container.querySelector('.fd-key')!.getAttribute('data-kind')).toBe('send');

    rerender(<Key kind="disconnect" label="Disconnect" onPress={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeInTheDocument();
    expect(screen.queryByText('Send')).toBeNull();
    expect(container.querySelector('[data-glyph]')!.getAttribute('data-glyph')).toBe('stop');
    expect(container.querySelector('.fd-key')!.getAttribute('data-kind')).toBe('disconnect');
  });

  it('the two kinds differ in form (glyph), not only in colour', () => {
    const glyphOf = (kind: 'send' | 'disconnect') => {
      const { container, unmount } = render(
        <Key kind={kind} label="x" onPress={() => undefined} />,
      );
      const g = container.querySelector('svg')!.innerHTML;
      unmount();
      return g;
    };
    expect(glyphOf('send')).not.toBe(glyphOf('disconnect'));
  });

  it('Key disconnect has an accessible name that says it stops waiting only', () => {
    render(
      <Key
        kind="disconnect"
        label="Disconnect"
        hint="Stops waiting only. The relay may keep working."
        onPress={() => undefined}
      />,
    );
    const button = screen.getByRole('button', { name: /stops waiting only/i });
    // The visible word stays the start of the name (WCAG 2.5.3 label in name).
    expect(button.getAttribute('aria-label')!.startsWith('Disconnect')).toBe(true);
    expect(button).toHaveTextContent('Disconnect');
    expect(button).not.toHaveTextContent(/stops waiting/i);
  });

  it('a send key needs no extra name: its label is its name', () => {
    render(<Key kind="send" label="Send" onPress={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Send' }).getAttribute('aria-label')).toBeNull();
  });

  it('presses with a click, Enter and Space', async () => {
    const onPress = vi.fn();
    const user = userEvent.setup();
    render(<Key kind="send" label="Send" onPress={onPress} />);
    const button = screen.getByRole('button', { name: 'Send' });
    await user.click(button);
    button.focus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onPress).toHaveBeenCalledTimes(3);
  });

  it('a disabled key does not press and says so', async () => {
    const onPress = vi.fn();
    const user = userEvent.setup();
    render(<Key kind="send" label="Send" disabled onPress={onPress} />);
    const button = screen.getByRole('button', { name: 'Send' });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('is a plain button: it never submits a form by itself', () => {
    render(<Key kind="send" label="Send" onPress={() => undefined} />);
    expect(screen.getByRole('button').getAttribute('type')).toBe('button');
  });
});
