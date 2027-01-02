// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultSource } from './defaultSource';
import { SourceError } from './source';

afterEach(() => {
  vi.unstubAllEnvs();
  delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
});

describe('defaultSource', () => {
  it('inside Tauri it is the Tauri source (which can start a relay)', () => {
    (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {};
    const s = defaultSource();
    expect(s.kind).toBe('tauri');
    expect(s.start).toBeTypeOf('function');
  });

  it('in a browser without VITE_WEB_MODE there is no way to enter details: nothing is found', async () => {
    vi.stubEnv('VITE_WEB_MODE', '');
    const s = defaultSource();
    expect(s.kind).toBe('none');
    expect(s.start).toBeUndefined();
    await expect(s.read()).rejects.toMatchObject({ code: 'not_found' });
    await expect(s.read()).rejects.toBeInstanceOf(SourceError);
  });

  it('only the exact value 1 turns web mode on', () => {
    for (const v of ['true', '0', 'yes', ' 1', '1 ']) {
      vi.stubEnv('VITE_WEB_MODE', v);
      expect(defaultSource().kind, v).toBe('none');
    }
    vi.stubEnv('VITE_WEB_MODE', '1');
    expect(defaultSource().kind).toBe('manual');
  });

  it('Tauri wins over web mode (a web-mode build inside the shell still asks Rust)', () => {
    vi.stubEnv('VITE_WEB_MODE', '1');
    (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {};
    expect(defaultSource().kind).toBe('tauri');
  });
});
