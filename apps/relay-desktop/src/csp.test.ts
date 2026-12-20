// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { csp, devCsp } from '../csp';

const root = join(import.meta.dirname, '..');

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
    // Fails (does not skip) when the file is missing, so Task 14 cannot forget it.
    const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')) as {
      app?: { security?: { csp?: string } };
    };
    expect(conf.app?.security?.csp).toBe(csp);
  });

  it('has no unsafe-inline or unsafe-eval in script-src', () => {
    const d = directives(csp);
    expect(d.get('script-src')).toEqual(["'self'"]);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost|ipc\.localhost)/);
  });

  it('denies everything not listed and allows only loopback connections', () => {
    const d = directives(csp);
    expect(d.get('default-src')).toEqual(["'none'"]);
    expect(d.get('style-src')).toEqual(["'self'"]);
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
    for (const k of ['base-uri', 'object-src']) expect(d.get(k)).toEqual(["'none'"]);
    expect(d.get('form-action')).toEqual(["'none'"]);
    expect(d.get('frame-ancestors')).toEqual(["'none'"]);
  });

  it('the dev policy differs only where the Vite dev server needs it (style and react-refresh)', () => {
    const prod = directives(csp);
    const dev = directives(devCsp);
    const changed = [...dev.keys()].filter(
      (k) => JSON.stringify(dev.get(k)) !== JSON.stringify(prod.get(k)),
    );
    expect(changed.sort()).toEqual(['script-src', 'style-src']);
  });
});
