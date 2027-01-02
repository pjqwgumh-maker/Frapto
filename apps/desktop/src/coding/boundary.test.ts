// SPDX-License-Identifier: Apache-2.0
// The coding screen's WebView code may use the browser-safe main entry of @frapto/app-server-client and
// nothing that needs Node. Three guards: the source has no such import (a), no `node:` import (b), and the
// bundle scan check-dist.mjs fails on what a bundler would leave behind (c).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// vitest runs with the package as its root (jsdom gives import.meta.url no file: scheme).
const src = join(process.cwd(), 'src');
const checkDist = join(process.cwd(), 'scripts', 'check-dist.mjs');

function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (/\.(ts|tsx)$/.test(e.name)) yield p;
  }
}
const isTest = (f: string) => /\.test\.(ts|tsx)$/.test(f) || /[\\/]test[\\/]/.test(f);
/** Module specifiers of import/export-from/dynamic import/require in a source text. */
function specifiers(text: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'`])([^"'`\n]+)\1/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[2] ?? '');
  return out;
}

describe('WebView source import boundary', () => {
  const shipped = [...sources(src)].filter((f) => !isTest(f));
  it('scans a real set of files (not vacuous)', () => {
    expect(shipped.length).toBeGreaterThan(20);
  });
  it('(a) nothing imports @frapto/app-server-client/node or agent-core shell internals', () => {
    const bad = shipped.flatMap((f) =>
      specifiers(readFileSync(f, 'utf8'))
        .filter(
          (s) =>
            /^@frapto\/app-server-client\/node(?:$|\/)/.test(s) ||
            /^@frapto\/agent-core\/shell(?:$|\/)/.test(s),
        )
        .map((s) => `${f}: ${s}`),
    );
    expect(bad).toEqual([]);
  });
  it('(b) nothing imports a node: module or a bare builtin', () => {
    const bad = shipped.flatMap((f) =>
      specifiers(readFileSync(f, 'utf8'))
        .filter((s) => s.startsWith('node:'))
        .map((s) => `${f}: ${s}`),
    );
    expect(bad).toEqual([]);
  });
  it('the specifier scanner sees the forms it must', () => {
    expect(
      specifiers(
        `import a from '@x/node';\nexport * from "node:fs";\nconst b = await import(\`node:os\`);\nconst c = require('fs');`,
      ),
    ).toEqual(['@x/node', 'node:fs', 'node:os', 'fs']);
  });
});

describe('check-dist fails what a bundler leaves behind (c)', () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  function run(js: string) {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-boundary-'));
    made.push(dir);
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'index.js'), js);
    return spawnSync(process.execPath, [checkDist, dir], { encoding: 'utf8' });
  }
  it('accepts a clean chunk', () => {
    expect(run('const a=1;export{a}').status).toBe(0);
  });
  it.each([
    ['vite stub', 'import x from"__vite-browser-external";x.spawn()'],
    ['externalized warning', 'console.warn("has been externalized for browser compatibility")'],
    ['Buffer', 'const b=Buffer.from("x")'],
    ['new Buffer', 'const b=new Buffer(4)'],
    ['process member', 'const p=process.platform'],
    ['process.env', 'const e=process.env.X'],
    ['process call of any member', 'const t=process.binding("fs")'],
    ['process.on', 'process.on("exit",()=>{})'],
    ['the node entry of the client', 'import"@frapto/app-server-client/node"'],
    ['child_process without prefix', 'import{spawn}from"child_process"'],
  ])('rejects %s', (_n, js) => {
    expect(run(js).status).toBe(1);
  });
});
