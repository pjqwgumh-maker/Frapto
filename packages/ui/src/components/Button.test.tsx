// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Button } from './Button';

describe('Button', () => {
  it('ignores clicks while busy', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button variant="primary" busy onClick={onClick}>
        save
      </Button>,
    );
    const b = screen.getByRole('button', { name: /save/ });
    expect(b).toHaveAttribute('aria-busy', 'true');
    await user.click(b);
    await user.type(b, '{Enter}');
    expect(onClick).not.toHaveBeenCalled();
  });

  it('fires clicks when idle and defaults to type=button', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button variant="secondary" onClick={onClick}>
        go
      </Button>,
    );
    const b = screen.getByRole('button', { name: 'go' });
    expect(b).toHaveAttribute('type', 'button');
    expect(b).not.toHaveAttribute('aria-busy', 'true');
    await user.click(b);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('marks the variant for styling', () => {
    render(<Button variant="danger">rm</Button>);
    expect(screen.getByRole('button')).toHaveAttribute('data-variant', 'danger');
  });
});
