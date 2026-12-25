// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo, type ConnectionSource } from '@frapto/api-client';
import { parseLoopbackUrl } from './manualSource';

// UNVERIFIED: not built or run in the authoring environment. The Rust side is
// src-tauri/src/lib.rs (`relay_connection`, `relay_reconnect`); both return
// {base_url, token, mode, owned}. A failed command rejects with a fixed code
// (`relay_missing` / `start_failed`) that is dropped here: any rejection means
// "no relay" to the gate, and `owned` says whether this app started the relay.

export type Invoke = (cmd: string) => Promise<unknown>;

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function realInvoke(cmd: string): Promise<unknown> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd);
}

function parse(v: unknown): ConnectionInfo {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const url = typeof o['base_url'] === 'string' ? parseLoopbackUrl(o['base_url']) : undefined;
  if (!url?.ok || typeof o['token'] !== 'string' || o['token'] === '') {
    throw new Error('invalid connection details');
  }
  const info: ConnectionInfo = { baseUrl: url.baseUrl, token: new Secret(o['token']) };
  if (typeof o['mode'] === 'string') info.mode = o['mode'];
  if (typeof o['owned'] === 'boolean') info.owned = o['owned'];
  return info;
}

/**
 * Details come from Rust, which reads `relay.json`. Errors are replaced with a
 * fixed message: an invoke error can carry a file path.
 */
export function tauriSource(invoke: Invoke = realInvoke): ConnectionSource {
  let cached: Promise<ConnectionInfo> | undefined;
  const read = (cmd: string): Promise<ConnectionInfo> =>
    invoke(cmd).then(parse, () => Promise.reject(new Error('could not read the relay connection')));
  return {
    kind: 'tauri',
    get() {
      cached ??= read('relay_connection');
      const p = cached;
      p.catch(() => {
        if (cached === p) cached = undefined;
      });
      return p;
    },
    refresh() {
      cached = read('relay_reconnect');
      const p = cached;
      p.catch(() => {
        if (cached === p) cached = undefined;
      });
      return p;
    },
  };
}
