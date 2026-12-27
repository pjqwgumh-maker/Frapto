// SPDX-License-Identifier: Apache-2.0
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import '../i18n';
import { ReadErrorState } from './ReadErrorState';

function view(divider?: boolean) {
  return render(
    <MemoryRouter>
      <ReadErrorState
        error={new Error('x')}
        title="t"
        body="b"
        retryLabel="r"
        onRetry={vi.fn()}
        {...(divider === undefined ? {} : { divider })}
      />
    </MemoryRouter>,
  ).container.querySelector('.fr-empty');
}

describe('ReadErrorState', () => {
  it('renders no divider above the message when there is nothing before it', () => {
    expect(view(false)).toHaveAttribute('data-rule', 'none');
  });
  it('keeps the divider by default (it separates the message from a heading)', () => {
    expect(view()).not.toHaveAttribute('data-rule', 'none');
  });
});
