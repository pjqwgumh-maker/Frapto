// SPDX-License-Identifier: Apache-2.0
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { DiffView } from './DiffView';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('DiffView', () => {
  it('renders added / changed / removed with shape and label', () => {
    render(
      <DiffView
        changes={[
          { path: 'aliases.gpt', op: 'add', after: 'fast' },
          {
            path: 'routes[name=main].targets[1].model',
            op: 'replace',
            before: 'a/x',
            after: 'b/y',
          },
          { path: 'providers[id=old]', op: 'remove', before: { id: 'old' } },
        ]}
      />,
    );
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByText('Added')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Changed')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Removed')).toBeInTheDocument();
    // The shape is a different drawing for each, not a colour.
    expect(rows.map((r) => r.querySelector('svg')?.getAttribute('data-shape'))).toEqual([
      'add',
      'change',
      'remove',
    ]);
    expect(within(rows[1]!).getByText('a/x')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('b/y')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('aliases.gpt')).toBeInTheDocument();
  });

  it('shows the values as the server sent them, objects as JSON', () => {
    render(<DiffView changes={[{ path: 'a', op: 'remove', before: { id: 'old', n: 1 } }]} />);
    expect(screen.getByText('{"id":"old","n":1}')).toBeInTheDocument();
  });

  it('shows nothing when there are no changes', () => {
    const { container } = render(<DiffView changes={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('caps a very long list and says how many were left out', () => {
    const many = Array.from({ length: 130 }, (_v, i) => ({ path: `a${i}`, op: 'add', after: i }));
    render(<DiffView changes={many} limit={100} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(100);
    expect(screen.getByText(/30 more/)).toBeInTheDocument();
  });
});
