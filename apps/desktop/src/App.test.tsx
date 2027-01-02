// SPDX-License-Identifier: Apache-2.0
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { i18n } from './i18n';
import en from './i18n/en.json';
import ja from './i18n/ja.json';

beforeEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});

describe('App', () => {
  it('shows its name from the catalogue, in the language that is set', async () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['app.name']);
    await act(async () => {
      await i18n.changeLanguage('ja');
    });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(ja['app.name']);
  });

  it('has the preference controls (language and theme)', () => {
    render(<App />);
    expect(screen.getAllByRole('button')).toHaveLength(2);
  });
});
