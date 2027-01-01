// SPDX-License-Identifier: Apache-2.0

/** The routes the picker can offer (read by the shell; the panel only shows them). */
export interface RoutesState {
  status: 'loading' | 'error' | 'ready';
  /** Names of the chat routes. */
  names: string[];
  retry(): void;
}
