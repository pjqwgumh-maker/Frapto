// SPDX-License-Identifier: Apache-2.0
export type ThemeChoice = 'light' | 'dark' | 'system';

/** Switches the palette. Persisting the choice is the app's job (localStorage['frapto.ui']). */
export function setTheme(t: ThemeChoice): void {
  document.documentElement.dataset['theme'] = t;
}
