// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = __dirname;
const sources = readdirSync(here).filter(
  (f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !/\.testkit\.tsx?$/.test(f),
);

/** The AdminClient methods that change something, send traffic, or reach a provider. */
const WRITERS = [
  'putConfig',
  'validateConfig',
  'diffConfig',
  'createRoute',
  'putRoute',
  'deleteRoute',
  'createProvider',
  'putProvider',
  'deleteProvider',
  'createKey',
  'deleteKey',
  'enableKey',
  'disableKey',
  'testProvider',
  'testKey',
  'chat',
  'fetch',
  'XMLHttpRequest',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'console',
];

describe('simulate layer has no way to write, send or store', () => {
  it('finds its own source files', () => {
    expect(sources).toEqual(
      expect.arrayContaining(['plan.ts', 'reasons.ts', 'useSimulate.ts', 'scheduler.ts']),
    );
  });
  it.each(WRITERS)('no source file mentions %s', (w) => {
    for (const f of sources) {
      const text = readFileSync(join(here, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(text, `${f} mentions ${w}`).not.toMatch(new RegExp(`\\b${w}\\b`));
    }
  });
  it('the only client call is simulateRoute', () => {
    const calls = new Set<string>();
    for (const f of sources) {
      const text = readFileSync(join(here, f), 'utf8');
      for (const m of text.matchAll(/\bclient\??\.(\w+)/g)) calls.add(m[1] ?? '');
    }
    expect([...calls]).toEqual(['simulateRoute']);
  });
});
