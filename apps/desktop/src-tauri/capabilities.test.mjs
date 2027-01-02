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
// Phase 4b (D6): the app-server child and the folders it may work in. `node_check` has no workspace_
// prefix (the plan names it so); its permission is `allow-node-check`.
const APPSERVER_COMMANDS = ['appserver_start', 'appserver_write', 'appserver_stop'];
const WORKSPACE_COMMANDS = [
  'workspace_pick',
  'workspace_check',
  'node_check',
  'workspace_list',
  'workspace_touch',
  'workspace_forget',
];
const EXPECTED_COMMANDS = [
  ...STORE_COMMANDS,
  ...RELAY_COMMANDS,
  ...APPSERVER_COMMANDS,
  ...WORKSPACE_COMMANDS,
];

// The complete permission list of the main window, written out: adding ANYTHING (a plugin permission, a
// scope, a wildcard such as `allow-appserver-*` or `core:default`) fails the test below until a person
// edits this list on purpose.
const EXACT_PERMISSIONS = [
  'core:event:allow-listen',
  'core:event:allow-unlisten',
  'allow-store-list',
  'allow-store-create',
  'allow-store-rename',
  'allow-store-set-route',
  'allow-store-remove',
  'allow-store-remove-all',
  'allow-store-entries',
  'allow-store-append',
  'allow-store-finish',
  'allow-store-recover-pending',
  'allow-store-status',
  'allow-relay-connection',
  'allow-relay-start',
  'allow-relay-quit',
  'allow-appserver-start',
  'allow-appserver-write',
  'allow-appserver-stop',
  'allow-workspace-pick',
  'allow-workspace-check',
  'allow-node-check',
  'allow-workspace-list',
  'allow-workspace-touch',
  'allow-workspace-forget',
];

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
  assert.deepEqual([...cap.permissions], EXACT_PERMISSIONS, 'the literal list, in order');
  assert.equal(new Set(cap.permissions).size, cap.permissions.length, 'no duplicate permission');
  // Nothing the page is granted comes from a plugin: the only namespaced entries are the two event ones.
  assert.deepEqual(
    cap.permissions.filter((p) => p.includes(':')),
    ['core:event:allow-listen', 'core:event:allow-unlisten'],
  );
  assert.deepEqual(cap.windows, ['main']);
  // A remote origin or extra webviews would hand the commands to another page.
  assert.equal(cap.remote, undefined);
  assert.equal(cap.webviews, undefined);
  assert.equal(cap.identifier, 'default');
});

test('the page gets no shell, fs, dialog, http, opener or sql permission, by name or by wildcard', () => {
  const cap = readJson('capabilities/default.json');
  const text = JSON.stringify(cap);
  for (const word of ['shell', 'fs', 'dialog', 'http', 'opener', 'sql', 'process', 'updater']) {
    assert.doesNotMatch(
      text,
      new RegExp(`(^|[^a-z])${word}[:-]`, 'i'),
      `${word}: in the capability`,
    );
  }
  assert.doesNotMatch(text, /\*/, 'no wildcard permission');
  assert.doesNotMatch(text, /:default/, 'no `<plugin>:default` bundle');
  // The native folder dialog is opened by Rust (`workspace_pick`); the page holds no handle to it.
  const pkg = readFileSync(join(here, '..', 'package.json'), 'utf8');
  assert.doesNotMatch(pkg, /@tauri-apps\/plugin-/, 'no JS plugin package in the page');
});

test('the appserver and workspace commands take only what they must from the page', () => {
  const ws = read('src/commands/workspace.rs');
  const app = read('src/commands/appserver_cmd.rs');
  const sig = (src, name) => {
    const m = new RegExp(
      String.raw`#\[tauri::command\]\s*pub (?:async )?fn ${name}\(([^)]*)\)`,
    ).exec(src);
    assert.ok(m, `${name} is a #[tauri::command]`);
    return m[1].replace(/\s+/g, ' ').trim().replace(/,$/, '');
  };
  // Not one of them takes a program, an argument list, an environment or a working directory:
  // the child is always `node <bundled frapto.mjs> app-server ...` with fixed arguments (D2).
  assert.equal(
    sig(app, 'appserver_start'),
    "app: AppHandle, state: State<'_, AppServerState>, on_event: Channel<Value>",
  );
  assert.equal(sig(app, 'appserver_write'), "state: State<'_, AppServerState>, line: String");
  assert.equal(sig(app, 'appserver_stop'), "state: State<'_, AppServerState>");
  assert.equal(sig(ws, 'workspace_pick'), "app: AppHandle, state: State<'_, WorkspaceState>");
  assert.equal(sig(ws, 'workspace_check'), "state: State<'_, WorkspaceState>, path: String");
  assert.equal(sig(ws, 'node_check'), '');
  assert.equal(sig(ws, 'workspace_list'), "state: State<'_, WorkspaceState>");
  assert.equal(sig(ws, 'workspace_touch'), "state: State<'_, WorkspaceState>, path: String");
  assert.equal(sig(ws, 'workspace_forget'), "state: State<'_, WorkspaceState>, path: String");
  assert.equal((app.match(/#\[tauri::command\]/g) ?? []).length, APPSERVER_COMMANDS.length);
  assert.equal((ws.match(/#\[tauri::command\]/g) ?? []).length, WORKSPACE_COMMANDS.length);
  // Errors cross IPC as `{ code }` with the fixed codes of the plan only.
  const codes = /pub const CODES: \[&str; 7\] = \[([^\]]*)\];/.exec(
    read('src/commands/cmd_error.rs'),
  );
  assert.ok(codes, 'cmd_error.rs declares CODES');
  assert.deepEqual(
    [...codes[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]),
    ['not_found', 'refused', 'invalid', 'too_large', 'not_running', 'already_running', 'io'],
  );
});

test('the native folder dialog is opened from Rust in one place; processes are started in known places only', () => {
  const dir = join(here, 'src/commands');
  const files = readdirSync(dir).filter((f) => f.endsWith('.rs'));
  const nonTest = (f) => read(`src/commands/${f}`).split('#[cfg(test)]\nmod tests')[0];
  const holding = (re) => files.filter((f) => re.test(nonTest(f))).sort();
  assert.deepEqual(holding(/blocking_pick_folder/), ['workspace.rs']);
  assert.deepEqual(holding(/DialogExt/), ['workspace.rs']);
  // (relay.rs: the 4a relay stop calls `kill`; the two new places run fixed programs with fixed arguments)
  assert.deepEqual(holding(/Command::new\(/), ['appserver.rs', 'node_check.rs', 'relay.rs']);
  assert.deepEqual(holding(/\.sidecar\(/), ['relay.rs']);
  assert.doesNotMatch(read('src/lib.rs'), /blocking_pick_folder|DialogExt|Command::new/);
  // The relay token never reaches the code that starts or talks to the app-server child.
  for (const f of ['appserver.rs', 'appserver_cmd.rs', 'node_check.rs', 'workspace.rs']) {
    assert.doesNotMatch(nonTest(f), /FRAPTO_RELAY_TOKEN|reveal\(\)/, `${f}: no relay token`);
  }
  // No output macro prints anything in the new code.
  for (const f of [
    'appserver.rs',
    'appserver_cmd.rs',
    'node_check.rs',
    'workspace.rs',
    'cmd_error.rs',
  ]) {
    assert.doesNotMatch(nonTest(f), /\b(e?println|dbg|eprint|print)!/, `${f}: prints nothing`);
  }
});

test('appserver_write judges the line first and writes on a blocking thread', () => {
  const src = read('src/commands/appserver_cmd.rs').split('#[cfg(test)]\nmod tests')[0];
  // the guard runs exactly once, before the only write to the child
  assert.equal((src.match(/check_write\(/g) ?? []).length, 1);
  assert.equal((src.match(/\.write_line\(/g) ?? []).length, 1);
  assert.ok(src.indexOf('check_write(') < src.indexOf('.write_line('), 'guard before write');
  const i = src.indexOf('pub async fn appserver_write(');
  assert.ok(i >= 0);
  const body = src.slice(i, src.indexOf('\n}\n', i));
  assert.match(body, /spawn_blocking\(/, 'a stuck pipe must not stall the async runtime');
  assert.match(body, /svc\.write\(/);
  // and the command never touches the host or the child itself
  assert.doesNotMatch(body, /write_line|Command|spawn\(/);
  // the start command takes no text to run: only the bundled CLI path is used
  const start = src.slice(src.indexOf('pub async fn appserver_start('));
  assert.match(start.slice(0, start.indexOf('\n}\n')), /cli_path\(&app\)/);
});

test('the app exit stops the app-server child (same hook as the relay)', () => {
  const lib = read('src/lib.rs');
  assert.match(lib, /RunEvent::Exit/);
  assert.match(lib, /appserver_cmd::stop_for_exit\(app\)/);
  assert.match(lib, /tauri_plugin_dialog::init\(\)/);
  const body = read('src/commands/appserver_cmd.rs');
  assert.match(body, /\.stop_for_exit\(\)/);
});

test('the bundled CLI is the only resource and the relay stays the only external binary', () => {
  const conf = readJson('tauri.conf.json');
  assert.deepEqual(conf.bundle.externalBin, ['binaries/frapto-relay']);
  assert.deepEqual(conf.bundle.resources, { 'resources/frapto.mjs': 'frapto.mjs' });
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
  assert.doesNotMatch(toml, /tauri-plugin-(fs|http|opener|process|os|sql|store|clipboard)/);
  assert.match(toml, /tauri-plugin-shell\s*=\s*"=2\.6\.0"/); // Rust-side sidecar start only
  // The one crate Phase 4b adds (D6): the folder picker, used from Rust only, exact pin, no features.
  assert.match(toml, /^tauri-plugin-dialog\s*=\s*"=2\.9\.0"$/m);
  assert.equal((toml.match(/tauri-plugin-dialog/g) ?? []).length, 1);
  assert.match(toml, /^libc\s*=\s*"=0\.2\.192"$/m);
  assert.match(toml, /^tauri\s*=\s*\{\s*version\s*=\s*"=2\.13\.1"/m);
  assert.match(toml, /tauri-build\s*=\s*\{\s*version\s*=\s*"=2\.8\.1"/);
  assert.match(
    toml,
    /relay-link\s*=\s*\{\s*path\s*=\s*"\.\.\/\.\.\/relay-desktop\/src-tauri\/relay-link"\s*\}/,
  );
  assert.match(toml, /desktop-store\s*=\s*\{\s*path\s*=\s*"desktop-store"\s*\}/);
  assert.match(toml, /members\s*=\s*\[\s*"\.",\s*"desktop-store"\s*\]/);
  // Every registry dependency is `=x.y.z` (D20); path dependencies have no version.
  const deps = toml
    .split(/^\[/m)
    .filter((s) => /^(build-)?dependencies\]|^target\.'cfg\(unix\)'\.dependencies\]/.test(s));
  assert.equal(deps.length, 3, 'a [dependencies], a [build-dependencies] and a unix-only table');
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
  assert.equal(
    (lib.match(/tauri_plugin_/g) ?? []).length,
    2,
    'exactly the shell and dialog plugins',
  );
  // main.rs only starts the library.
  assert.match(read('src/main.rs'), /frapto_desktop_lib::run\(\)/);
});
