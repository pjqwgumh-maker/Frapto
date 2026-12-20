// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Banner } from './Banner';
import { EmptyState } from './EmptyState';
import { Field } from './Field';
import { Strip } from './Strip';
import { Tick } from './Tick';

describe('Tick', () => {
  it.each(['ok', 'fallback', 'failed'] as const)(
    '%s has its own shape and an accessible name',
    (kind) => {
      const { container } = render(<Tick kind={kind} label={`L-${kind}`} />);
      expect(screen.getByRole('img', { name: `L-${kind}` })).toBeInTheDocument();
      expect(container.querySelector('svg')?.getAttribute('data-shape')).toBe(kind);
    },
  );
});

describe('Strip', () => {
  it('marks selection with aria-current and a data flag', () => {
    render(
      <Strip as="li" selected>
        row
      </Strip>,
    );
    const li = screen.getByText('row');
    expect(li.tagName).toBe('LI');
    expect(li).toHaveAttribute('aria-current', 'true');
    expect(li).toHaveAttribute('data-selected', 'true');
  });

  it('renders a real button when asked', () => {
    render(<Strip as="button">pick</Strip>);
    expect(screen.getByRole('button', { name: 'pick' })).toHaveAttribute('type', 'button');
  });
});

describe('Field', () => {
  it('wires label, hint and error to the control', () => {
    render(
      <Field label="Name" hint="Used in routes" error="Already taken">
        {(id, aria) => <input id={id} {...aria} />}
      </Field>,
    );
    const input = screen.getByLabelText('Name');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    const described = input.getAttribute('aria-describedby') ?? '';
    expect(described.split(' ').length).toBe(2);
    expect(document.getElementById(described.split(' ')[1] ?? '')).toHaveTextContent(
      'Already taken',
    );
  });

  it('is valid without an error', () => {
    render(<Field label="Name">{(id, aria) => <input id={id} {...aria} />}</Field>);
    expect(screen.getByLabelText('Name')).not.toHaveAttribute('aria-invalid');
  });
});

describe('Banner', () => {
  it('uses alert for errors and status otherwise', () => {
    const { rerender } = render(<Banner tone="error" title="Bad" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Bad');
    rerender(
      <Banner tone="info" title="FYI">
        body
      </Banner>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('FYI');
    rerender(<Banner tone="warn" title="Careful" />);
    expect(screen.getByRole('status')).toHaveTextContent('Careful');
  });
});

describe('EmptyState', () => {
  it('shows title, body and the action', () => {
    render(
      <EmptyState title="No providers" body="Add the first one" action={<button>add</button>} />,
    );
    expect(screen.getByRole('heading', { name: 'No providers' })).toBeInTheDocument();
    expect(screen.getByText('Add the first one')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'add' })).toBeInTheDocument();
  });
});
