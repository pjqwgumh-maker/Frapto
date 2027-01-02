// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { csp, devCsp } from './csp';
import config from './vite.config';

function directives(policy: string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) m.set(name, values);
  }
  return m;
}

describe('csp', () => {
  it('tauri.conf.json csp equals csp.ts', () => {
    // Fails (does not skip) when the file is missing, so the shell cannot lose its policy unnoticed.
    const conf = JSON.parse(
      readFileSync(join(import.meta.dirname, 'src-tauri', 'tauri.conf.json'), 'utf8'),
    ) as { app?: { security?: { csp?: unknown } } };
    expect(conf.app?.security?.csp).toBe(csp);
  });

  it('csp has no unsafe-inline, unsafe-eval, wasm-unsafe-eval or remote hosts', () => {
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval'); // also covers 'wasm-unsafe-eval'
    expect(csp).not.toContain('wasm-unsafe-eval');
    expect(csp).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost|ipc\.localhost)/);
    expect(csp).not.toMatch(/wss?:\/\/(?!127\.0\.0\.1|localhost)/);
    expect(csp).not.toMatch(/\*(?!;|\s|$)\.|https?:\/\/\*/); // no wildcard host
    expect(directives(csp).get('script-src')).toEqual(["'self'"]);
    expect(directives(csp).get('style-src')).toEqual(["'self'"]);
  });

  // Review M8, decided: both stay.
  //  - `ws://`: the connection layer's status stream (`openEventStream` of @frapto/api-client, used by
  //    ConnectionProvider) is a WebSocket to the relay's /admin/v1/events. Remove it and the page cannot see
  //    the relay go down or come back.
  //  - Any loopback port (`:*`): the relay's port is not fixed. The shell discovers it at runtime (relay.json
  //    or the environment), so it cannot be written into a policy that is a build-time string. The host part
  //    is what keeps the token on this machine, and the page additionally refuses a non-loopback address
  //    before it sends anything (parseLoopbackUrl and the Rust side agree).
  it('denies everything not listed and allows only loopback and ipc connections', () => {
    const d = directives(csp);
    expect(d.get('default-src')).toEqual(["'none'"]);
    expect(d.get('font-src')).toEqual(["'self'"]);
    expect(d.get('img-src')).toEqual(["'self'", 'data:']);
    expect(d.get('connect-src')).toEqual([
      "'self'",
      'ipc:',
      'http://ipc.localhost',
      'http://127.0.0.1:*',
      'ws://127.0.0.1:*',
      'http://localhost:*',
      'ws://localhost:*',
    ]);
    for (const k of ['base-uri', 'object-src', 'form-action', 'frame-ancestors']) {
      expect(d.get(k)).toEqual(["'none'"]);
    }
    expect([...d.keys()].sort()).toEqual(
      [
        'base-uri',
        'connect-src',
        'default-src',
        'font-src',
        'form-action',
        'frame-ancestors',
        'img-src',
        'object-src',
        'script-src',
        'style-src',
      ].sort(),
    );
  });

  it('the dev policy differs from the production one only in script-src and style-src, and only by unsafe-inline', () => {
    const prod = directives(csp);
    const dev = directives(devCsp);
    const changed = [...dev.keys()].filter(
      (k) => JSON.stringify(dev.get(k)) !== JSON.stringify(prod.get(k)),
    );
    expect(changed.sort()).toEqual(['script-src', 'style-src']);
    for (const k of changed) {
      expect(dev.get(k)).toEqual([...(prod.get(k) ?? []), "'unsafe-inline'"]);
    }
    expect(devCsp).not.toContain('unsafe-eval');
    expect([...dev.keys()].sort()).toEqual([...prod.keys()].sort());
  });
});

describe('vite config', () => {
  it('serves the strict policy from vite preview on :4174 (Relay Desktop uses :4173) and the dev policy from vite dev', () => {
    expect(config.preview?.port).toBe(4174);
    expect(config.preview?.strictPort).toBe(true);
    expect(config.preview?.host).toBe('127.0.0.1');
    expect(config.preview?.headers?.['Content-Security-Policy']).toBe(csp);
    expect(config.server?.headers?.['Content-Security-Policy']).toBe(devCsp);
    expect(config.server?.host).toBe('127.0.0.1');
  });

  it('never inlines assets as data: URLs (img-src data: stays a fallback, not a build output)', () => {
    expect(config.build?.assetsInlineLimit).toBe(0);
  });
});
