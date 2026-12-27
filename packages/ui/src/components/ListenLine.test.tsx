// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ListenLine } from './ListenLine';

describe('ListenLine', () => {
  it('lists every item as a label with its value, in order', () => {
    render(
      <ListenLine
        items={[
          { label: 'Config lines', value: '38' },
          { label: 'Values hidden', value: '2' },
        ]}
      />,
    );
    const items = screen.getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual(['Config lines38', 'Values hidden2']);
  });

  it('puts values in Mono and renders the actions below', () => {
    const { container } = render(
      <ListenLine items={[{ label: 'Tokens', value: '1,900' }]}>
        <button type="button">Send</button>
      </ListenLine>,
    );
    expect(container.querySelector('.fr-mono')).toHaveTextContent('1,900');
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });

  it('is a named group so a screen reader announces it as a unit', () => {
    render(<ListenLine label="What will be sent" items={[{ label: 'Tokens', value: '1' }]} />);
    expect(screen.getByRole('group', { name: 'What will be sent' })).toBeInTheDocument();
  });
});
