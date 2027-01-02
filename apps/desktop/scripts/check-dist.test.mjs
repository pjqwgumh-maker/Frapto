// SPDX-License-Identifier: Apache-2.0
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-dist.mjs', import.meta.url));
const made = [];

function dist(files) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-dist-'));
  made.push(dir);
  mkdirSync(join(dir, 'assets'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const run = (dir) => spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });

after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

test('check-dist accepts a clean bundle', () => {
  const r = run(
    dist({ 'assets/index-1.js': 'const a=1;export{a}', 'index.html': '<html></html>' }),
  );
  assert.equal(r.status, 0, r.stderr);
});

test('check-dist rejects a bundle containing node: imports', () => {
  for (const src of [
    'import fs from"node:fs";fs.x()',
    'const h=await import("node:http")',
    "const p=require('node:path')",
  ]) {
    const r = run(dist({ 'assets/index-1.js': src }));
    assert.equal(r.status, 1, src);
    assert.match(r.stderr, /index-1\.js/);
    assert.match(r.stderr, /node:/);
  }
});

test('check-dist rejects Buffer and process.env in a chunk', () => {
  const buf = run(dist({ 'assets/a.js': 'const b=Buffer.from("x")' }));
  assert.equal(buf.status, 1);
  assert.match(buf.stderr, /Buffer/);
  const env = run(dist({ 'assets/a.mjs': 'const k=process.env.HOME' }));
  assert.equal(env.status, 1);
  assert.match(env.stderr, /process\.env/);
});

test('check-dist looks in nested directories and every JS extension', () => {
  const dir = dist({});
  mkdirSync(join(dir, 'assets', 'deep'));
  writeFileSync(join(dir, 'assets', 'deep', 'chunk.mjs'), 'import"node:os"');
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /chunk\.mjs/);
});

test('check-dist does not flag words that merely contain the scanned names', () => {
  const r = run(
    dist({
      'assets/a.js':
        'const MyBuffer=1;const unprocess={env:1};const s="a node: b";export{MyBuffer,unprocess,s}',
    }),
  );
  assert.equal(r.status, 0, r.stderr);
});

test('check-dist does not flag an object key named node (react-dom emits {node:n,offset:t})', () => {
  const r = run(dist({ 'assets/a.js': 'function f(n,t){return{node:n,offset:t}}export{f}' }));
  assert.equal(r.status, 0, r.stderr);
});

test('check-dist refuses an empty or missing directory instead of passing', () => {
  assert.equal(run(dist({})).status, 2);
  assert.equal(run(join(tmpdir(), 'desktop-dist-does-not-exist')).status, 2);
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
});

const MARK = 'frapto:web-mode-manual-connection';

test('check-dist rejects a bundle that still holds the web-mode manual connection form', () => {
  const dir = dist({ 'assets/a.js': `const m="${MARK}";export{m}` });
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /web-mode/);
  assert.match(r.stderr, /a\.js/);
});

test('check-dist --web-mode allows the form (the E2E build) but still rejects Node-only code', () => {
  const ok = spawnSync(
    process.execPath,
    [script, dist({ 'assets/a.js': `const m="${MARK}"` }), '--web-mode'],
    { encoding: 'utf8' },
  );
  assert.equal(ok.status, 0, ok.stderr);
  const bad = spawnSync(
    process.execPath,
    [script, dist({ 'assets/a.js': `const m="${MARK}";import"node:fs"` }), '--web-mode'],
    { encoding: 'utf8' },
  );
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /node:/);
  // The flag is the only way: an unknown flag is refused, not ignored.
  const unknown = spawnSync(process.execPath, [script, dist({ 'assets/a.js': 'x=1' }), '--nope'], {
    encoding: 'utf8',
  });
  assert.equal(unknown.status, 2);
});

// Review I1: Vite replaces a Node builtin it cannot bundle by an empty stub and leaves no `node:` string,
// so the patterns below are what is left to see in a bundle. Each test feeds one fake chunk, so removing a
// pattern from check-dist.mjs turns exactly its test red.
const rejected = (src, rule) => {
  const r = run(dist({ 'assets/a.js': src }));
  assert.equal(r.status, 1, `should reject: ${src}`);
  assert.ok(r.stderr.includes(rule), `${src}: the report names "${rule}" (got ${r.stderr})`);
};

test('check-dist rejects the browser-external stub markers of Vite', () => {
  rejected('var x=__vite-browser-external;', 'Vite browser-external stub');
  rejected('import x from"/__vite-browser-external:fs"', 'Vite browser-external stub');
  rejected(
    'console.warn("Module \\"fs\\" has been externalized for browser compatibility.")',
    'externalized-for-browser text',
  );
  rejected('Module externalized for browser compatibility', 'externalized-for-browser text');
});

test('check-dist rejects node:fs, node:http and node:crypto imports in every form', () => {
  for (const m of ['fs', 'http', 'crypto', 'fs/promises']) {
    for (const src of [
      `import a from"node:${m}"`,
      `import{x}from'node:${m}'`,
      `const a=await import(\`node:${m}\`)`,
      `const a=require("node:${m}")`,
    ]) {
      rejected(src, 'node: import');
    }
  }
});

test('check-dist rejects bare builtin specifiers (fs, http, crypto, child_process, ...)', () => {
  for (const m of [
    'fs',
    'http',
    'https',
    'crypto',
    'child_process',
    'path',
    'os',
    'net',
    'fs/promises',
  ]) {
    rejected(`import a from"${m}";a()`, 'bare builtin import');
    rejected(`import{x}from'${m}'`, 'bare builtin import');
    rejected(`const a=await import("${m}")`, 'bare builtin import');
    rejected(`const a=require('${m}')`, 'bare builtin import');
  }
});

test('check-dist rejects new Buffer( and typeof Buffer and globalThis.Buffer', () => {
  rejected('const b=new Buffer(4)', 'Buffer (global)');
  rejected('const has=typeof Buffer!=="undefined"', 'Buffer (global)');
  rejected('const B=globalThis.Buffer', 'Buffer (global)');
  rejected('const b=Buffer.from("x")', 'Buffer (global)');
});

test('check-dist rejects process.platform, cwd, nextTick and the other Node-only process members', () => {
  for (const member of [
    'platform',
    'cwd()',
    'nextTick(f)',
    'versions.node',
    'argv',
    'stdout',
    'hrtime()',
    'exit(1)',
  ]) {
    rejected(`const p=process.${member}`, 'process (Node-only member)');
  }
});

test('check-dist rejects bare require( and require.resolve(', () => {
  rejected('const a=require("./x.cjs")', 'require(');
  rejected('const a=require(name)', 'require(');
  rejected('const p=require.resolve("x")', 'require(');
  rejected(';require("x")', 'require(');
});

test('check-dist keeps real-bundle code that only looks like those patterns', () => {
  for (const src of [
    // react-dom emits an object key named node
    'function f(n,t){return{node:n,offset:t}}export{f}',
    // a property, a longer name, and a string that merely mentions the words
    'const a=x.require("y"),b=myrequire("z"),c=unrequire(1),d=$require(2);export{a,b,c,d}',
    'const s="a require call in text";const t="Buffer is a name";export{s,t}',
    'const a=navigator.platform,b=myprocess.platform,c=unprocess.cwd(),d=processor.argv;export{a,b,c,d}',
    'import a from"react";import{b}from"./chunk-1.js";import("./lazy.js");export{a,b}',
    'const u="https://example.org/fs";const f="fs";export{u,f}',
    'const e=typeof BufferSource,t=MyBuffer.from(1),g=globalThis.BufferLike;export{e,t,g}',
    'const n="the crypto module";const o={crypto:1,http:2,fs:3};export{n,o}',
  ]) {
    const r = run(dist({ 'assets/a.js': src }));
    assert.equal(r.status, 0, `${src}\n${r.stderr}`);
  }
});

test('check-dist rejects any process member and the Node entry names, but not react-dom guarded process.emit', () => {
  rejected('process.on("exit",f)', 'process (Node-only member)');
  rejected('process.binding("fs")', 'process (Node-only member)');
  rejected('import"@frapto/app-server-client/node"', 'Node-only Frapto entry');
  rejected('import"@frapto/agent-core/shell/marker"', 'Node-only Frapto entry');
  const ok = run(
    dist({
      'assets/a.js':
        'typeof process==`object`&&typeof process.emit==`function`&&process.emit(`uncaughtException`,e);const unprocess={x:1};unprocess.x',
    }),
  );
  assert.equal(ok.status, 0, ok.stderr);
});
