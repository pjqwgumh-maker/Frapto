// SPDX-License-Identifier: Apache-2.0
//
// Reads from values that come from outside (errors thrown by a client, header data) without trusting them:
// only an own DATA property is read, so no getter runs and nothing is looked up on the prototype chain.

/** The value of an own data property, or undefined. Never throws (a hostile Proxy just reads as empty). */
export function ownValue(o: unknown, key: string): unknown {
  try {
    if (typeof o !== 'object' || o === null) return undefined;
    const d = Object.getOwnPropertyDescriptor(o, key);
    return d !== undefined && 'value' in d ? (d.value as unknown) : undefined;
  } catch {
    return undefined;
  }
}
