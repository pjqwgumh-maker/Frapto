// SPDX-License-Identifier: Apache-2.0

/** An own-property check, so `constructor` and `__proto__` are never words of a closed list. */
export function hasOwn(table: object, word: unknown): boolean {
  return typeof word === 'string' && Object.hasOwn(table, word);
}
