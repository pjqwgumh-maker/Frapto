// SPDX-License-Identifier: Apache-2.0
import { manualSource } from './manualSource';
import { SourceError, type ConnectionSource } from './source';
import { isTauri, tauriSource } from './tauriSource';

/** A plain browser without web mode: nowhere to look, nothing to enter. */
function noSource(): ConnectionSource {
  return { kind: 'none', read: () => Promise.reject(new SourceError('not_found')) };
}

/**
 * Inside Tauri: Rust. In a browser: the typed-in form, only when the build was made with
 * `VITE_WEB_MODE=1` (development and E2E). Vite replaces that test with a constant, so a production build
 * drops `manualSource` (manualSource.test.ts and check-dist.mjs keep it that way).
 */
export function defaultSource(): ConnectionSource {
  if (isTauri()) return tauriSource();
  if (import.meta.env.VITE_WEB_MODE === '1') return manualSource();
  return noSource();
}
