// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';
import { setTheme } from './theme';

afterEach(() => document.documentElement.removeAttribute('data-theme'));

describe('setTheme', () => {
  it('writes data-theme on <html>', () => {
    setTheme('dark');
    expect(document.documentElement.dataset['theme']).toBe('dark');
    setTheme('light');
    expect(document.documentElement.dataset['theme']).toBe('light');
    setTheme('system');
    expect(document.documentElement.dataset['theme']).toBe('system');
  });
});
