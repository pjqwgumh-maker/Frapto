// SPDX-License-Identifier: Apache-2.0
// Static checks of the Tauri shell's permission surface. The shell itself is not run in CI here,
// so the files that decide what the WebView may reach are pinned by text: the capability, the
// command list in build.rs, the handler list in lib.rs, tauri.conf.json and the Cargo manifest.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sidecarFileName, sidecarOutDir } from '../scripts/prepare-sidecar.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));

// The commands the WebView may call (Task 8: store_*, Task 9: relay_*). A new one goes here AND in
// build.rs, lib.rs and the capability; the cross-checks below fail if any of the four drifts.
const STORE_COMMANDS = [
  'store_list',
  'store_create',
  'store_rename',
  'store_set_route',
  'store_remove',
  'store_remove_all',
  'store_entries',
  'store_append',
  'store_finish',
  'store_recover_pending',
  'store_status',
];
const RELAY_COMMANDS = ['relay_connection', 'relay_start', 'relay_quit'];
const EXPECTED_COMMANDS = [...STORE_COMMANDS, ...RELAY_COMMANDS];

const FORBIDDEN_PREFIX =
  /^(fs|shell|http|opener|dialog|process|os|clipboard|updater|sql|store)[:-]/;

function buildRsCommands() {
  const m = /const COMMANDS: &\[&str\] = &\[([^\]]*)\];/.exec(read('build.rs'));
  assert.ok(m, 'build.rs must declare `const COMMANDS: &[&str] = &[...]`');
  return [...m[1].matchAll(/"([a-z][a-z0-9_]*)"/g)].map((x) => x[1]).sort();
}

function handlerCommands() {
  const m = /generate_handler!\[([^\]]*)\]/.exec(read('src/lib.rs'));
  assert.ok(m, 'lib.rs must register its handlers with tauri::generate_handler![...]');
  return m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.split('::').pop())
    .sort();
}

function rustSources() {
  const dir = join(here, 'src/commands');
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.rs'))
        .map((f) => `src/commands/${f}`)
    : [];
  return ['src/lib.rs', ...files].map(read).join('\n');
}

function grantedCommands(cap) {
  return cap.permissions
    .filter((p) => p.startsWith('allow-'))
    .map((p) => p.slice('allow-'.length).replaceAll('-', '_'))
    .sort();
}

test('capability lists exactly the allowed permissions', () => {
  const cap = readJson('capabilities/default.json');
  assert.ok(Array.isArray(cap.permissions));
  for (const p of cap.permissions) {
    assert.equal(typeof p, 'string', 'no scoped (object) permission entries');
    assert.doesNotMatch(p, FORBIDDEN_PREFIX);
    assert.doesNotMatch(p, /shell|execute|spawn|scope|sidecar/);
  }
  const wanted = [
    'core:event:allow-listen',
    'core:event:allow-unlisten',
    ...EXPECTED_COMMANDS.map((c) => `allow-${c.replaceAll('_', '-')}`),
  ].sort();
  assert.deepEqual([...cap.permissions].sort(), wanted);
  assert.deepEqual(cap.windows, ['main']);
  // A remote origin or extra webviews would hand the commands to another page.
  assert.equal(cap.remote, undefined);
  assert.equal(cap.webviews, undefined);
  assert.equal(cap.identifier, 'default');
});

test('every command in lib.rs has a permission entry and every permission has a command', () => {
  const cap = readJson('capabilities/default.json');
  const declared = buildRsCommands();
  const registered = handlerCommands();
  const granted = grantedCommands(cap);
  assert.deepEqual(registered, declared, 'lib.rs handlers vs build.rs COMMANDS');
  assert.deepEqual(granted, declared, 'capability permissions vs build.rs COMMANDS');
  assert.deepEqual(
    declared,
    [...EXPECTED_COMMANDS].sort(),
    'the fixed list at the top of this file',
  );
  const rust = rustSources();
  for (const c of declared) assert.match(rust, new RegExp(`fn ${c}\\(`), `fn ${c} exists`);
});

test('the capability check is not vacuous: it sees a permission without a command and the reverse', () => {
  // The same comparison the test above makes, run on made-up inputs, so that an empty list
  // today cannot hide a broken comparison tomorrow.
  const compare = (granted, declared) =>
    JSON.stringify([...granted].sort()) === JSON.stringify([...declared].sort());
  assert.equal(compare(['a_b'], ['a_b']), true);
  assert.equal(compare(['a_b'], []), false);
  assert.equal(compare([], ['a_b']), false);
  assert.deepEqual(
    grantedCommands({ permissions: ['core:event:allow-listen', 'allow-store-list'] }),
    ['store_list'],
  );
});

test('the store commands are exactly the ten operations of ConversationStore plus store_status', () => {
  // The same names as the methods in src/store/tauriStore.ts (its test pins the calls).
  const wire = readFileSync(join(here, '..', 'src', 'store', 'tauriStore.ts'), 'utf8');
  const table = /const CMD = \{([^}]*)\} as const;/.exec(wire);
  assert.ok(table, 'tauriStore.ts declares its commands in `const CMD = {...} as const`');
  const named = [...table[1].matchAll(/'(store_[a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(named, [...STORE_COMMANDS].sort(), 'tauriStore.ts vs STORE_COMMANDS');
  assert.deepEqual(
    buildRsCommands().filter((c) => c.startsWith('store_')),
    [...STORE_COMMANDS].sort(),
  );
  for (const c of STORE_COMMANDS) {
    assert.doesNotMatch(c, /sql|query|exec|path|file|pragma|raw/, `${c}: no way to say "SQL"`);
  }
});

test('every store command runs the operation its name says, and takes no path, sql or file argument', () => {
  const src = read('src/commands/store.rs');
  const op = (c) => c.slice('store_'.length).replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
  for (const c of STORE_COMMANDS.filter((x) => x !== 'store_status')) {
    const m = new RegExp(
      String.raw`#\[tauri::command\]\s*pub async fn ${c}\(([^)]*)\)[^{]*\{\s*call\(state, "([A-Za-z]+)"`,
    ).exec(src);
    assert.ok(m, `${c} is a #[tauri::command] that calls call(state, "<op>", ...)`);
    assert.equal(m[2], op(c), `${c} runs ${op(c)}`);
    // Only the managed state and one JSON value: nothing that names a path, a file or a statement.
    const params = m[1].replace(/\s+/g, ' ').trim().replace(/,$/, '');
    assert.match(
      params,
      /^state: State<'_, StoreState>(, args: Option<Value>)?$/,
      `${c} parameters: ${params}`,
    );
  }
  // Exactly the eleven command attributes, no more.
  assert.equal((src.match(/#\[tauri::command\]/g) ?? []).length, STORE_COMMANDS.length);
  assert.match(src, /pub fn store_status\(state: State<'_, StoreState>\) -> Value/);
});

test('the relay commands are exactly discovery, start and quit, and take nothing from the page', () => {
  const src = read('src/commands/relay.rs');
  const code = src.split('#[cfg(test)]\nmod tests')[0];
  const cmdRe = /#\[tauri::command\]\s*pub (?:async )?fn (\w+)\(([^)]*)\)/g;
  assert.deepEqual(
    [...code.matchAll(cmdRe)].map((m) => m[1]),
    RELAY_COMMANDS,
    'the #[tauri::command] functions of relay.rs, in order',
  );
  for (const m of code.matchAll(cmdRe)) {
    // The only parameter is the app handle: no address, token, path or program name from the page.
    assert.equal(m[2].replace(/\s+/g, ' ').trim(), 'app: AppHandle', `${m[1]} parameters`);
  }
  assert.equal((code.match(/#\[tauri::command\]/g) ?? []).length, RELAY_COMMANDS.length);
  // relay_connection is discovery only: its body neither names start nor spawn.
  const body = (name) => {
    const i = code.indexOf(`pub async fn ${name}(`);
    assert.ok(i >= 0, name);
    return code.slice(i, code.indexOf('\n}\n', i));
  };
  assert.doesNotMatch(body('relay_connection'), /\bstart\b|\bspawn\(|sidecar|shell/);
  assert.match(body('relay_start'), /start\(/);
  // The sidecar is named in exactly one place and is started with a fixed argument list.
  assert.equal((code.match(/\.sidecar\(/g) ?? []).length, 1);
  assert.match(code, /\.sidecar\("frapto-relay"\)/);
  assert.match(code, /\.args\(\["serve"\]\)/);
  // The client-side address and token variables are not handed to the relay it starts.
  assert.match(code, /env_clear\(\)/);
  assert.match(code, /\.envs\(std::env::vars\(\)\.filter\(\|\(k, _\)\| inherit_env\(k\)\)\)/);
  // Errors cross IPC as the four fixed codes only.
  assert.match(
    code,
    /pub const CODES: \[&str; 4\] = \["not_found", "auth", "start_failed", "timeout"\];/,
  );
});

test('the page-side source calls only relay commands and only those without arguments', () => {
  const ts = readFileSync(join(here, '..', 'src', 'app', 'connection', 'tauriSource.ts'), 'utf8');
  const table = /const CMD = \{([^}]*)\} as const;/.exec(ts);
  assert.ok(table, 'tauriSource.ts declares its commands in `const CMD = {...} as const`');
  const named = [...table[1].matchAll(/'(relay_[a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(named, ['relay_connection', 'relay_start'], 'tauriSource.ts calls');
  for (const n of named) assert.ok(RELAY_COMMANDS.includes(n), `${n} is a known relay command`);
  // `invoke(cmd)`: never a second argument that could carry an address or a token to Rust.
  assert.doesNotMatch(ts, /invoke\([^)]*,/);
});

test('sidecar name matches externalBin', () => {
  const conf = readJson('tauri.conf.json');
  assert.deepEqual(conf.bundle.externalBin, ['binaries/frapto-relay']);
  const ext = conf.bundle.externalBin[0];
  const triple = 'x86_64-unknown-linux-gnu';
  // Tauri looks for `<externalBin>-<triple>[.exe]`; prepare-sidecar must produce exactly that file
  // in the directory tauri.conf.json names.
  assert.equal(sidecarFileName(triple), `${basename(ext)}-${triple}`);
  assert.equal(
    sidecarFileName('x86_64-pc-windows-msvc'),
    `${basename(ext)}-x86_64-pc-windows-msvc.exe`,
  );
  const out = sidecarOutDir(join(here, '..', '..', '..'));
  assert.equal(out, join(here, dirname(ext)));
  // The Go main package it builds exists.
  assert.ok(existsSync(join(here, '..', '..', '..', 'relay', 'cmd', basename(ext), 'main.go')));
});

test('tauri.conf.json names the app, has no asset protocol and no dangerous flags', () => {
  const conf = readJson('tauri.conf.json');
  assert.equal(conf.productName, 'Frapto Desktop');
  assert.equal(conf.identifier, 'dev.frapto.desktop');
  assert.equal(conf.app.withGlobalTauri, false);
  assert.deepEqual(conf.app.security.assetProtocol, { enable: false });
  assert.doesNotMatch(JSON.stringify(conf), /dangerous/i);
  assert.equal(conf.app.security.dangerousDisableAssetCspModification, undefined);
  assert.equal(conf.app.security.devCsp, undefined, 'one policy only: the strict one');
  assert.equal(typeof conf.app.security.csp, 'string');
  assert.deepEqual(
    conf.app.windows.map((w) => w.label),
    ['main'],
  );
  assert.equal(conf.bundle.targets, 'all');
  // The bundled web view files come from the Vite build, not from a URL.
  assert.equal(conf.build.frontendDist, '../dist');
  assert.equal(conf.plugins, undefined, 'no plugin configuration (no shell scope)');
});

test('the Cargo manifests pin every dependency exactly and add no fs/http/dialog/opener/sql plugin', () => {
  const toml = read('Cargo.toml');
  assert.doesNotMatch(toml, /tauri-plugin-(fs|http|dialog|opener|process|os|sql|store|clipboard)/);
  assert.match(toml, /tauri-plugin-shell\s*=\s*"=2\.6\.0"/); // Rust-side sidecar start only
  assert.match(toml, /^tauri\s*=\s*\{\s*version\s*=\s*"=2\.13\.1"/m);
  assert.match(toml, /tauri-build\s*=\s*\{\s*version\s*=\s*"=2\.8\.1"/);
  assert.match(
    toml,
    /relay-link\s*=\s*\{\s*path\s*=\s*"\.\.\/\.\.\/relay-desktop\/src-tauri\/relay-link"\s*\}/,
  );
  assert.match(toml, /desktop-store\s*=\s*\{\s*path\s*=\s*"desktop-store"\s*\}/);
  assert.match(toml, /members\s*=\s*\[\s*"\.",\s*"desktop-store"\s*\]/);
  // Every registry dependency is `=x.y.z` (D20); path dependencies have no version.
  const deps = toml.split(/^\[/m).filter((s) => /^(build-)?dependencies\]/.test(s));
  assert.equal(deps.length, 2, 'a [dependencies] and a [build-dependencies] table');
  for (const table of deps) {
    for (const line of table.split('\n').slice(1)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.includes('path =')) continue;
      assert.match(t, /"=\d+\.\d+\.\d+"/, `exact pin: ${t}`);
    }
  }
  for (const f of ['Cargo.lock', 'desktop-store/Cargo.toml']) assert.ok(existsSync(join(here, f)));
});

test('the shell source prints no interpolated text and registers the shell plugin for Rust use only', () => {
  const lib = read('src/lib.rs');
  // Output macros may print fixed text only: no interpolation, no conversation text.
  assert.doesNotMatch(lib, /dbg!|e?println!\([^)]*(\{|token|path)/i);
  assert.match(lib, /tauri_plugin_shell::init\(\)/);
  // main.rs only starts the library.
  assert.match(read('src/main.rs'), /frapto_desktop_lib::run\(\)/);
});
