// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo } from '@frapto/api-client';
import {
  parseLoopbackUrl,
  SourceError,
  type ConnectionSource,
  type SourceErrorCode,
} from './source';

// UNVERIFIED: not run in the authoring environment (no window). The Rust side is
// src-tauri/src/commands/relay.rs: `relay_connection` (discovery only, never starts anything) and
// `relay_start` (attach, or start the bundled relay once). Both take no argument and answer
// `{ base_url, token, mode: 'attached' | 'owned' }`. A failure is one of four code strings
// (`not_found`, `auth`, `start_failed`, `timeout`); this file keeps the code and drops everything else.

const CMD = { read: 'relay_connection', start: 'relay_start' } as const;

const RUST_CODES: ReadonlySet<string> = new Set(['not_found', 'auth', 'start_failed', 'timeout']);

export type Invoke = (cmd: string) => Promise<unknown>;

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function realInvoke(cmd: string): Promise<unknown> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd);
}

/** Only an exact code survives. Any other rejection (a path, an address, a token, a stack) becomes `unavailable`. */
function failure(e: unknown): SourceError {
  const code: SourceErrorCode =
    typeof e === 'string' && RUST_CODES.has(e) ? (e as SourceErrorCode) : 'unavailable';
  return new SourceError(code);
}

/** Builds the details from Rust's reply, field by field: anything else it sent is not kept. */
function parse(v: unknown): ConnectionInfo {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const url = typeof o['base_url'] === 'string' ? parseLoopbackUrl(o['base_url']) : undefined;
  const mode = o['mode'];
  if (
    !url?.ok ||
    typeof o['token'] !== 'string' ||
    o['token'] === '' ||
    (mode !== 'attached' && mode !== 'owned')
  ) {
    throw new SourceError('invalid');
  }
  return { baseUrl: url.baseUrl, token: new Secret(o['token']), mode, owned: mode === 'owned' };
}

/**
 * Details come from Rust, which reads `relay.json` (or the environment). The token is wrapped in `Secret`
 * the moment it arrives and is held nowhere in this object.
 */
export function tauriSource(invoke: Invoke = realInvoke): ConnectionSource {
  const call = (cmd: string): Promise<ConnectionInfo> => {
    let p: Promise<unknown>;
    try {
      p = Promise.resolve(invoke(cmd));
    } catch {
      return Promise.reject(new SourceError('unavailable'));
    }
    return p.then(parse, (e: unknown) => Promise.reject(failure(e)));
  };
  return {
    kind: 'tauri',
    read: () => call(CMD.read),
    start: () => call(CMD.start),
  };
}
