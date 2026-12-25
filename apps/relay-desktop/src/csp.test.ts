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

const tauriDir = join(root, 'src-tauri');
const readJson = (rel: string) => JSON.parse(readFileSync(join(tauriDir, rel), 'utf8')) as unknown;

describe('tauri shell configuration', () => {
  type Conf = {
    productName?: string;
    app?: { withGlobalTauri?: boolean; security?: Record<string, unknown> };
    bundle?: { externalBin?: string[]; targets?: unknown };
  };
  type Cap = { windows?: string[]; permissions?: unknown[]; remote?: unknown; webviews?: unknown };

  it('capabilities grant only event listening and the shell’s own relay commands (no fs/shell/http/opener/dialog)', () => {
    const cap = readJson('capabilities/default.json') as Cap;
    const perms = (cap.permissions ?? []).map((p) => (typeof p === 'string' ? p : '<object>'));
    expect(perms.every((p) => typeof p === 'string' && p !== '<object>')).toBe(true);
    for (const p of perms) {
      expect(p).not.toMatch(/^(fs|shell|http|opener|dialog|process|os|clipboard|updater)[:-]/);
      expect(p).not.toMatch(/shell|execute|spawn|scope/);
      expect(
        p === 'core:event:allow-listen' ||
          p === 'core:event:allow-unlisten' ||
          /^allow-[a-z-]+$/.test(p),
      ).toBe(true);
    }
    // Only what the page needs from core: listening for the shell's quit request.
    expect(perms.filter((p) => p.startsWith('core:')).sort()).toEqual([
      'core:event:allow-listen',
      'core:event:allow-unlisten',
    ]);
    expect(cap.windows).toEqual(['main']);
    // A remote origin would hand these commands to a web page.
    expect(cap.remote).toBeUndefined();
  });

  it('the granted commands are exactly the ones build.rs declares and the page invokes', () => {
    const cap = readJson('capabilities/default.json') as Cap;
    const granted = (cap.permissions as string[])
      .filter((p) => p.startsWith('allow-'))
      .map((p) => p.slice('allow-'.length).replaceAll('-', '_'))
      .sort();
    const build = readFileSync(join(tauriDir, 'build.rs'), 'utf8');
    const declared = [...build.matchAll(/^\s*"([a-z_]+)",$/gm)].map((m) => m[1]).sort();
    expect(granted).toEqual(declared);
    const rust = readFileSync(join(tauriDir, 'src/lib.rs'), 'utf8');
    for (const c of declared) expect(rust).toContain(`fn ${c}(`);
    const used = ['connection/tauriSource.ts', 'shell/desktopBridge.ts']
      .map((f) => readFileSync(join(root, 'src/app', f), 'utf8'))
      .join('\n');
    const invoked = [...used.matchAll(/(?:invoke|read)\(\s*'([a-z_]+)'/g)].map((m) => m[1]).sort();
    // Both ways: no command is granted that the page never calls (dead grants), and
    // the page calls nothing that is not declared.
    expect([...new Set(invoked)]).toEqual(declared);
  });

  it('tauri.conf.json has no asset protocol and no dangerous CSP flags', () => {
    const conf = readJson('tauri.conf.json') as Conf;
    const sec = conf.app?.security ?? {};
    expect(JSON.stringify(sec)).not.toMatch(/dangerous/i);
    expect(sec['assetProtocol']).toEqual({ enable: false });
    expect(sec['dangerousDisableAssetCspModification']).toBeUndefined();
    expect(conf.app?.withGlobalTauri).toBe(false);
    expect(JSON.stringify(conf)).not.toMatch(/dangerous/i);
  });

  it('names the product and bundles the relay as a sidecar', () => {
    const conf = readJson('tauri.conf.json') as Conf;
    expect(conf.productName).toBe('Frapto Relay');
    expect(conf.bundle?.externalBin).toEqual(['binaries/frapto-relay']);
    expect(conf.bundle?.targets).toBe('all');
  });

  it('the Cargo manifest does not pull in the fs, http or dialog plugins', () => {
    const toml = readFileSync(join(tauriDir, 'Cargo.toml'), 'utf8');
    expect(toml).not.toMatch(/tauri-plugin-(fs|http|dialog|opener|process|os)/);
    expect(toml).toMatch(/tauri-plugin-shell/); // Rust-side sidecar start only
    const lib = readFileSync(join(tauriDir, 'src/lib.rs'), 'utf8');
    // Output macros may print fixed text only: no interpolation, no token.
    expect(lib).not.toMatch(/dbg!|e?println!\([^)]*(\{|token|path)/i);
  });
});
