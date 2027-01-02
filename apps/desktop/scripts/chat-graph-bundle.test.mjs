// SPDX-License-Identifier: Apache-2.0
// Review I2. The shipped bundle does not contain the chat and store code yet (main.tsx renders only the
// shell and the connection layer), so `check:bundle:desktop` says nothing about it. This builds a probe
// bundle of EVERY non-test module under src/ (so a module added later is picked up without editing this
// file), with the app's own Vite config, and runs check-dist on it.
//
// What this proves: the modules, and everything they import from node_modules and the workspace packages
// (relay-client/browser, agent-core/browser, @tauri-apps/api, ...), bundle for a browser without a Node
// builtin (the `noNodeBuiltins` plugin would stop the build) and leave nothing check-dist rejects.
// What it does NOT prove: that the app's real entry imports them (when the UI does, `check:bundle:desktop`
// covers it for real), or that they run in a WebView. Code behind a dynamic runtime condition is judged by
// what it imports, not by what it does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('..', import.meta.url));
const src = join(app, 'src');
const vite = join(app, 'node_modules', 'vite', 'bin', 'vite.js');
const checkDist = join(app, 'scripts', 'check-dist.mjs');
const made = [];
const nodeEntry = join(app, '..', '..', 'packages', 'app-server-client', 'src', 'node.ts');
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** Every module the app could ship: not a test, not the test kit, not the test setup. */
function* modules(dir) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'test') yield* modules(p);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.|^testkit\.|\.d\.ts$/.test(name)) {
      yield p;
    }
  }
}

function probe(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'desktop-graph-'));
  made.push(root);
  writeFileSync(
    join(root, 'index.html'),
    '<html><body><script type="module" src="./m.js"></script></body></html>',
  );
  // main.tsx mounts the app; manualSource.ts is the web-mode-only form, which web-mode-bundle.test.mjs covers.
  const files = [...modules(src)].filter((f) => !/[\\/](main\.tsx|manualSource\.ts)$/.test(f));
  const lines = files.map((f, i) => `import * as m${i} from ${JSON.stringify(f)};`);
  for (const [name, text] of Object.entries(extra)) {
    writeFileSync(join(root, name), text);
    lines.push(
      `import * as x_${name.replace(/\W/g, '_')} from ${JSON.stringify(join(root, name))};`,
    );
  }
  const names = lines.map((l) => /import \* as (\w+)/.exec(l)[1]);
  lines.push(`globalThis.__probe = [${names.join(',')}];`);
  writeFileSync(join(root, 'm.js'), lines.join('\n'));
  return { root, files };
}

function productionEnv() {
  const env = { ...process.env };
  delete env.VITE_WEB_MODE;
  return env;
}

function build(root) {
  const out = join(root, 'out');
  const r = spawnSync(
    process.execPath,
    [
      vite,
      'build',
      root,
      '--outDir',
      out,
      '--emptyOutDir',
      '--config',
      join(app, 'vite.config.ts'),
    ],
    { cwd: app, encoding: 'utf8', env: productionEnv() },
  );
  return { r, out };
}
const check = (out) => spawnSync(process.execPath, [checkDist, out], { encoding: 'utf8' });
const bundleText = (out) =>
  readdirSync(join(out, 'assets'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(join(out, 'assets', f), 'utf8'))
    .join('\n');

test('the chat and store modules bundle for a browser with no Node code', () => {
  const { root, files } = probe();
  const names = files.map((f) => relative(src, f));
  for (const must of [
    'chat/runTurn.ts',
    'chat/useChatTurn.ts',
    'store/tauriStore.ts',
    'store/memoryStore.ts',
    'coding/appserver.ts',
  ]) {
    assert.ok(names.includes(must), `the probe covers ${must}`);
  }
  const { r, out } = build(root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(existsSync(out));
  // Not vacuous: code from the modules and from the browser entries of the packages is really in it.
  const text = bundleText(out);
  for (const marker of [
    'store_append',
    'StreamInterrupted',
    'relay_connection',
    'frapto-desktop',
    // The app-server client and protocol (the main entry) really are in the graph, so the scan is not vacuous.
    'AppServerClientError',
    '524288',
  ]) {
    assert.ok(text.includes(marker), `the bundle holds ${marker}`);
  }
  const c = check(out);
  assert.equal(c.status, 0, c.stderr);
});

test('the same probe fails check-dist when one of the modules uses Buffer or process', () => {
  const { root } = probe({
    'bad.ts': 'export const b = Buffer.from("x"); export const p = process.platform;',
  });
  const { r, out } = build(root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const c = check(out);
  assert.equal(
    c.status,
    1,
    'check-dist sees Node globals inside a probe that includes the chat code',
  );
  assert.match(c.stderr, /Buffer/);
  assert.match(c.stderr, /process/);
});

test('the same probe stops at build time when one of the modules imports a Node builtin', () => {
  const { root } = probe({
    'bad.ts': 'import { readFileSync } from "node:fs"; export const f = readFileSync;',
  });
  const { r } = build(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /Node builtin "node:fs"/);
});

test('the same probe stops at build time when a module imports the Node entry of the app-server client', () => {
  const { root } = probe({
    'bad.ts': `import { spawnAppServer } from ${JSON.stringify(nodeEntry)}; export const f = spawnAppServer;`,
  });
  const { r } = build(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /Node builtin "node:child_process"/);
});
