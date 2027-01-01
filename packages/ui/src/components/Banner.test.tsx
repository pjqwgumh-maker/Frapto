// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Banner } from './Banner';

describe('Banner live role', () => {
  it('an error is an alert, a warning or note is a status', () => {
    const { rerender } = render(<Banner tone="error" title="Broke" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Broke');
    rerender(<Banner tone="warn" title="Careful" />);
    expect(screen.getByRole('status')).toHaveTextContent('Careful');
    rerender(<Banner tone="info" title="Note" />);
    expect(screen.getByRole('status')).toHaveTextContent('Note');
  });

  it('silent keeps the text but drops the live role for a warning or note', () => {
    const { rerender } = render(<Banner tone="warn" silent title="Careful" />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('Careful')).toBeInTheDocument();
    rerender(<Banner tone="info" silent title="Note" />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('Note')).toBeInTheDocument();
  });

  it('an error cannot be silenced', () => {
    render(<Banner tone="error" silent title="Broke" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Broke');
  });
});
