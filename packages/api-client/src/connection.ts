// SPDX-License-Identifier: Apache-2.0

const inspectCustom = Symbol.for('nodejs.util.inspect.custom');

/**
 * Holds a secret string. The value is reachable only through `reveal()`; every
 * implicit conversion (template strings, JSON, util.inspect, console) prints
 * `[redacted]`. The value lives in a private field so it is not an own
 * enumerable property either.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): '[redacted]' {
    return '[redacted]';
  }

  toJSON(): '[redacted]' {
    return '[redacted]';
  }

  [inspectCustom](): '[redacted]' {
    return '[redacted]';
  }
}

export interface ConnectionInfo {
  baseUrl: string;
  token: Secret;
  mode?: string;
  owned?: boolean;
}

/**
 * Where the connection details come from. `refresh()` re-reads them (a rotated
 * token, a restarted relay on another port) and is what the client calls once
 * after a 401.
 */
export interface ConnectionSource {
  kind: 'tauri' | 'manual';
  get(): Promise<ConnectionInfo>;
  refresh(): Promise<ConnectionInfo>;
}
