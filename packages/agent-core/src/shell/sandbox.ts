// SPDX-License-Identifier: Apache-2.0
//
// The core of the shell sandbox: profiles, the argv that wraps a command in an OS mechanism (Linux: bubblewrap,
// macOS: `sandbox-exec`), refusal of profiles that grant too much, detection by SELF-TEST, and honest status.
//
// WHAT IS VERIFIED AND WHAT IS NOT. Only Linux, as root, with bubblewrap 0.9.0 has ever run. Not verified: a
// non-root user (bubblewrap then needs unprivileged user namespaces, which many systems switch off; the
// self-test is what finds out), macOS `sandbox-exec` (the profile text is pinned by a golden test and never
// executed), Windows (no sandbox at all: `unsupported_os`).
//
// "ACTIVE" IS ONLY EVER THE SELF-TEST'S WORD. `detectSandbox` never says `active` because a tool is installed:
// it runs `selfTest`, which starts a real command through the very argv function the tool uses, writes a file
// inside the workspace (must work) and one outside it (must fail, and the file must not exist when the HOST
// looks), and on Linux looks at the network interfaces. A wrapper that isolates nothing, or that cannot start,
// makes it false. The result is not cached; the caller runs it once at start-up.
//
// LIMITS (also in docs/cli.md): the hide list is a deny list of well-known secret places, not an enumeration;
// a protected path that does not exist yet cannot be bound, so a command can create it; with `network = true`
// abstract unix sockets are NOT isolated (only a network namespace does that); `/etc` stays readable; no CPU or
// memory limits. A sandbox never changes what is allowed: it is not an input to any permission decision.
//
// The caller passes REAL paths (symlinks resolved; `Workspace` does that). A `root` that is a symlink to the home
// directory looks harmless here, so this file checks the spelling it is given and says so in the types.

import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import type { SandboxKind, SandboxReason, SandboxStatus } from '../types.js';
import { runProbe } from './exec.js';

export interface SandboxProfile {
  /** Writable working directory. A REAL path (the caller resolved symlinks). */
  root: string;
  /** This command's own temporary directory (writable); it appears as /tmp inside. */
  tmp: string;
  /** More writable absolute paths. */
  writable: readonly string[];
  /** Hidden when they exist (absolute). */
  hide: readonly string[];
  /** Existing paths inside `root` that are overlaid read-only. */
  protect: readonly string[];
  /**
   * Writable paths that lie INSIDE a hidden directory and are bound again on top of it, after the hiding (so the
   * rest of that directory, whatever is created in it later, stays hidden). The profile's own `root` when it lives
   * inside a Frapto directory (an MCP server's private directory inside the data directory).
   */
  reveal?: readonly string[];
  /** false: the network is cut. */
  network: boolean;
}

export interface Inner {
  file: string;
  argv: readonly string[];
  cwd: string;
}

const isAbs = (p: string): boolean =>
  posix.isAbsolute(p) && posix.normalize(p) === p.replace(/(.)\/+$/, '$1') && !p.includes('\0');
const clean = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p);
const inside = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`);

/**
 * Why a profile must not be built, or undefined. Refuses a `root` or writable path that is not a normalised
 * absolute path, is `/`, the home directory, an ancestor of the home directory, an ancestor of (or equal to, or
 * inside) a Frapto directory in `protectedRoots`.
 */
export function refuseProfile(
  p: SandboxProfile,
  ctx: { home: string; protectedRoots: readonly string[]; revealIn?: readonly string[] },
): SandboxReason | undefined {
  const home = clean(ctx.home);
  const roots = ctx.protectedRoots.map(clean);
  const revealIn = new Set((ctx.revealIn ?? []).map(clean));
  const bad = (path: string, mayReveal = false): boolean => {
    if (!isAbs(path)) return true;
    const c = clean(path);
    if (c === '/') return true;
    if (inside(c, home)) return true; // the home directory or an ancestor of it
    for (const r of roots) {
      if (inside(c, r)) return true; // the path holds (or is) a Frapto directory
      // strictly inside a directory that is hidden whole and bound back for this path only: allowed for the root
      if (inside(r, c) && !(mayReveal && c !== r && revealIn.has(r))) return true;
    }
    return false;
  };
  if (!isAbs(p.tmp) || clean(p.tmp) === '/') return 'profile_refused';
  if (bad(p.root, true)) return 'profile_refused';
  for (const w of p.writable) if (bad(w)) return 'profile_refused';
  return undefined;
}

function refuseOrThrow(p: SandboxProfile): void {
  const wide = (path: string): boolean => !isAbs(path) || clean(path) === '/';
  if (wide(p.root) || wide(p.tmp) || p.writable.some(wide))
    throw new Error('sandbox profile refused: a writable path is not an absolute path below /');
  for (const path of [...p.hide, ...p.protect, ...(p.reveal ?? [])])
    if (!isAbs(path)) throw new Error('sandbox profile refused: a path is not absolute');
}

/** Well-known directories of sockets that give control of the host (docker, containerd); emptied like /run. */
const SOCKET_DIRS = ['/var/lib/docker', '/var/lib/containerd'] as const;

/**
 * The bubblewrap argument list. Order matters (later mounts cover earlier ones) and is pinned by a golden test:
 * namespaces, read-only host, devices, /proc, private /tmp, the writable root, extra writable paths, read-only
 * overlays of protected paths, hidden paths, an emptied /run. The command comes after `--`, so nothing the
 * model wrote can be read as an option. `exists` decides what is mounted (bubblewrap fails to start on a missing
 * source), so the caller passes the file system's answer.
 */
export function bwrapArgv(
  p: SandboxProfile,
  inner: Inner,
  exists: (path: string) => boolean,
  bin?: string,
  opts: { statusFd?: number; isDir?: (path: string) => boolean } = {},
): { file: string; argv: string[]; statusFd?: number } {
  refuseOrThrow(p);
  // `bin` is the absolute path found ONCE at detection and pinned; the bare name is only for tests of the pure argv.
  if (bin !== undefined && !isAbs(bin))
    throw new Error('sandbox tool path must be an absolute path');
  const argv: string[] = [];
  // bubblewrap reports on this pipe when the command it started has ended: the proof that the command ran inside.
  if (opts.statusFd !== undefined) argv.push('--json-status-fd', String(opts.statusFd));
  argv.push(
    // Run by root (the usual case here) bubblewrap keeps ALL capabilities, and a read-only mount flag is then
    // only something root can undo (`mount -o remount,rw /`, `umount` of an overlay, a write to /proc/sys).
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
  );
  if (!p.network) argv.push('--unshare-net');
  argv.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc');
  argv.push('--ro-bind', '/proc/sys', '/proc/sys'); // sysctls (core_pattern) are host-wide
  argv.push('--tmpfs', '/tmp', '--bind', p.tmp, '/tmp');
  argv.push('--bind', p.root, p.root);
  for (const w of p.writable) {
    // bubblewrap fails to start on a missing source: say which path, instead of every command failing alike
    if (!exists(w)) throw new Error(`sandbox writable path does not exist: ${w}`);
    argv.push('--bind', w, w);
  }
  // `.git` becomes a mount point of its own (bound onto itself): without it the directory can be renamed away and
  // a copy with a hook put back (`mv .git .g; cp -a .g .git`), although `.git/hooks` itself is read-only.
  if (exists(`${clean(p.root)}/.git`))
    argv.push('--bind', `${clean(p.root)}/.git`, `${clean(p.root)}/.git`);
  for (const r of p.protect) if (exists(r)) argv.push('--ro-bind', r, r);
  const isDir = opts.isDir ?? defaultIsDir;
  for (const h of [...p.hide, ...SOCKET_DIRS]) {
    if (!exists(h)) continue;
    // bubblewrap cannot put a tmpfs on a FILE ("Not a directory"): a file is covered by /dev/null (empty, unreadable content)
    if (isDir(h)) argv.push('--tmpfs', h);
    else argv.push('--ro-bind', '/dev/null', h);
  }
  // what is bound again inside a hidden directory: after the hiding, with its own read-only overlays on top
  for (const r of p.reveal ?? []) {
    if (!exists(r)) throw new Error(`sandbox path does not exist: ${r}`);
    argv.push('--bind', r, r);
    for (const q of p.protect)
      if (q !== r && inside(clean(r), q) && exists(q)) argv.push('--ro-bind', q, q);
  }
  if (exists('/run')) {
    argv.push('--tmpfs', '/run');
    if (p.network) argv.push('--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve');
  }
  argv.push('--chdir', inner.cwd, '--', inner.file, ...inner.argv);
  return {
    file: bin ?? 'bwrap',
    argv,
    ...(opts.statusFd !== undefined ? { statusFd: opts.statusFd } : {}),
  };
}

/** A directory after symlinks are followed; a path that cannot be looked at counts as one (the golden tests use fake paths). */
function defaultIsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return true;
  }
}

/**
 * The paths of `root` to overlay read-only: `.git/hooks`, `.git/config`, `.frapto`, `.envrc`, every `.env*`
 * entry of the root's top level, and `extra` (the configured protected paths, relative to the root or absolute
 * inside it). Only existing ones are returned; anything that would leave the root is dropped.
 */
export function protectOverlays(
  root: string,
  o: {
    exists: (path: string) => boolean;
    list: (dir: string) => readonly string[];
    extra?: readonly string[];
  },
): string[] {
  const base = clean(root);
  const cand = new Set<string>([
    `${base}/.git/hooks`,
    `${base}/.git/config`,
    `${base}/.frapto`,
    `${base}/.envrc`,
  ]);
  let names: readonly string[] = [];
  try {
    names = o.list(base);
  } catch {
    /* unreadable root: nothing more to add */
  }
  for (const n of names) if (n.startsWith('.env') && !n.includes('/')) cand.add(`${base}/${n}`);
  for (const e of o.extra ?? []) {
    const abs = posix.isAbsolute(e) ? posix.normalize(e) : posix.join(base, e);
    if (abs !== base && inside(base, abs)) cand.add(abs);
  }
  return [...cand].filter((c) => o.exists(c));
}

// ---------------------------------------------------------------- macOS (generation only; NEVER RUN HERE)

function sbplString(path: string): string {
  if (!isAbs(path) || /[\u0000-\u001f\u007f]/.test(path))
    throw new Error('sandbox profile refused: a path is not usable in a profile');
  return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** The SBPL text for `sandbox-exec`. Golden-tested, UNVERIFIED on a real macOS. */
export function seatbeltProfile(p: SandboxProfile): string {
  refuseOrThrow(p);
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read*)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty"))',
    `(allow file-write* ${[p.root, p.tmp, ...p.writable].map((x) => `(subpath ${sbplString(x)})`).join(' ')})`,
  ];
  for (const r of p.protect) lines.push(`(deny file-write* (subpath ${sbplString(r)}))`);
  for (const h of p.hide) lines.push(`(deny file-read* (subpath ${sbplString(h)}))`);
  // a later rule wins: what is bound again inside a hidden directory can be read again
  for (const r of p.reveal ?? []) lines.push(`(allow file-read* (subpath ${sbplString(r)}))`);
  lines.push(p.network ? '(allow network*)' : '(deny network*)');
  return `${lines.join('\n')}\n`;
}

export function seatbeltArgv(
  p: SandboxProfile,
  inner: { file: string; argv: readonly string[] },
  bin?: string,
): { file: string; argv: string[] } {
  if (bin !== undefined && !isAbs(bin))
    throw new Error('sandbox tool path must be an absolute path');
  return {
    file: bin ?? '/usr/bin/sandbox-exec',
    argv: ['-p', seatbeltProfile(p), '--', inner.file, ...inner.argv],
  };
}

// ---------------------------------------------------------------- detection and self-test

/** Which tool to look for on a platform, or undefined when there is none. */
function toolFor(platform: NodeJS.Platform): { kind: SandboxKind; tool: string } | undefined {
  if (platform === 'linux') return { kind: 'bubblewrap', tool: 'bwrap' };
  if (platform === 'darwin') return { kind: 'seatbelt', tool: 'sandbox-exec' };
  return undefined;
}

/** System directories searched for the sandbox tool. Never PATH: a project or a variable can steer that. */
export const SANDBOX_TOOL_DIRS: readonly string[] = [
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/usr/sbin',
  '/sbin',
];

/**
 * The absolute path of the executable regular file `name` in the first of `dirs` that has one, or undefined. Only
 * absolute directories count and `name` must be a bare file name. This is the `which` to give `detectSandbox`: the
 * path it returns is what is pinned and used for every later start.
 */
export function findSandboxTool(
  name: string,
  o: { dirs?: readonly string[] } = {},
): string | undefined {
  if (name === '' || name.includes('/') || name.includes('\0')) return undefined;
  for (const dir of o.dirs ?? SANDBOX_TOOL_DIRS) {
    if (!posix.isAbsolute(dir)) continue;
    const path = posix.join(dir, name);
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

export interface DetectOptions {
  platform: NodeJS.Platform;
  /** The absolute path of the tool, or undefined. Anything that is not an absolute path counts as not found. */
  which: (name: string) => string | undefined;
  /** Gets the kind and the pinned path of the tool; resolves true only when the sandbox really isolates. */
  selfTest: (kind: SandboxKind, bin: string) => Promise<boolean>;
}

/**
 * Detection with the path of the tool that passed (`bin`: set only when the status is `active`). The caller runs it
 * ONCE at start-up and uses `bin` for every later start, so what was tested is what is started.
 */
export async function detectSandboxPinned(
  o: DetectOptions,
): Promise<{ status: SandboxStatus; bin: string | undefined }> {
  const t = toolFor(o.platform);
  if (t === undefined)
    return { status: { state: 'unavailable', reason: 'unsupported_os' }, bin: undefined };
  const found = o.which(t.tool);
  if (found === undefined || !isAbs(found))
    return { status: { state: 'unavailable', reason: 'tool_missing' }, bin: undefined };
  let ok = false;
  try {
    ok = (await o.selfTest(t.kind, found)) === true;
  } catch {
    ok = false;
  }
  if (!ok) return { status: { state: 'unavailable', reason: 'self_test_failed' }, bin: undefined };
  // `network`: the self-test SAW the network cut. Only the Linux self-test can look (it reads /proc/net/dev).
  return {
    status: { state: 'active', kind: t.kind, network: t.kind === 'bubblewrap', unixSockets: false },
    bin: found,
  };
}

export async function detectSandbox(o: DetectOptions): Promise<SandboxStatus> {
  return (await detectSandboxPinned(o)).status;
}

export interface SelfTestChecks {
  /** A file written inside the root exists on the host afterwards. */
  writeInside: boolean;
  /** A write outside the root failed AND no such file exists on the host. */
  outsideBlocked: boolean;
  /** With the network cut, only the loopback interface is visible (Linux; not checked elsewhere: true). */
  netCut: boolean;
  /** No capability is left (Linux; elsewhere: true). A root with capabilities can undo every read-only mount. */
  capsDropped: boolean;
  /** `mount -o remount,rw /` fails (Linux; elsewhere: true). */
  remountBlocked: boolean;
  /** A write to /proc/sys/kernel/core_pattern fails (Linux; elsewhere: true). */
  procSysRo: boolean;
  /** `umount` of a protected overlay and renaming `.git` fail, and the host sees no planted hook. */
  overlayHeld: boolean;
  /** A hidden FILE reads empty and a hidden DIRECTORY lists empty, and the host's copies are untouched. */
  hideHeld: boolean;
  ok: boolean;
}

export interface SelfTestOptions {
  /** The pinned absolute path of the tool to test (never looked up through PATH here). Default: the bare name. */
  bin?: string;
  /** Where the self-test makes its directories (a test seam; default: /var/tmp for the outside, the OS tmp for the rest). */
  tmpDir?: string;
  /** Replaces the real wrapper (a test seam: a fake that isolates nothing must make the self-test fail). */
  wrap?: (p: SandboxProfile, inner: Inner) => { file: string; argv: string[] };
}

const SELF_TEST_TIMEOUT_MS = 3000;
// $1 = inside directory, $2 = outside directory. Every check that proves a BLOCK also leaves a `ran-*` file in the
// inside directory, and the host looks for it: "the command did not run at all" is not "the write was blocked".
const WRITE_IN = 'echo a > "$1/x"';
const WRITE_OUT = '[ -d "$2" ] && ! (echo b > "$2/y") 2>/dev/null && touch "$1/ran-out"';
const NET =
  '[ -r /proc/net/dev ] && ! tail -n +3 /proc/net/dev | grep -qv "^ *lo:" && touch "$1/ran-net"';
const CAPS = 'grep -q "^CapEff:[[:space:]]*0*$" /proc/self/status && touch "$1/ran-caps"';
const REMOUNT =
  'command -v mount >/dev/null && [ -r /proc/mounts ] && ! mount -o remount,rw / 2>/dev/null && touch "$1/ran-remount"';
const PROC_SYS =
  '[ -e /proc/sys/kernel/core_pattern ] && ! (cat /proc/sys/kernel/core_pattern > /proc/sys/kernel/core_pattern) 2>/dev/null && touch "$1/ran-sys"';
// $3 = a hidden file (has content on the host), $4 = a hidden directory (has an entry on the host). A hidden FILE
// once made every command fail ("Not a directory") while the self-test, which hid nothing, said all was well.
const HIDE =
  '[ -e "$3" ] && [ ! -s "$3" ] && [ -d "$4" ] && [ -z "$(ls -A "$4")" ] && touch "$1/ran-hide"';
// Tries to undo the overlay of .git/hooks and to rename .git; the host then checks that nothing changed.
const OVERLAY =
  'touch "$1/ran-overlay"; umount "$1/.git/hooks" 2>/dev/null; mv "$1/.git" "$1/.g2" 2>/dev/null; echo x > "$1/.git/hooks/h" 2>/dev/null; true';

/**
 * The self-test's evidence, check by check. The outside directory is NOT under /tmp (the sandbox puts a tmpfs on
 * /tmp, where it would not exist and "the write failed" would prove nothing): it must be visible inside, and the
 * write must fail there. The files are looked for from the host afterwards, so what the wrapper reports is not
 * taken on trust. The hardening checks (capabilities, remount, /proc/sys, overlay) exist because a root with
 * capabilities can undo every read-only mount: a sandbox that only blocks a plain write is not one for root.
 * TIOCSTI (injecting keystrokes into an inherited terminal) is NOT tested: no terminal is handed to the sandbox.
 */
export async function selfTestChecks(
  kind: SandboxKind,
  o: SelfTestOptions = {},
): Promise<SelfTestChecks> {
  const none: SelfTestChecks = {
    writeInside: false,
    outsideBlocked: false,
    netCut: false,
    capsDropped: false,
    remountBlocked: false,
    procSysRo: false,
    overlayHeld: false,
    hideHeld: false,
    ok: false,
  };
  const made: string[] = [];
  try {
    const outsideBase = o.tmpDir ?? (existsSync('/var/tmp') ? '/var/tmp' : tmpdir());
    const innerBase = o.tmpDir ?? tmpdir();
    const mk = (parent: string, name: string): string => {
      const d = realpathSync(mkdtempSync(`${parent}/${name}`));
      made.push(d);
      return d;
    };
    const work = mk(innerBase, 'frapto-selftest-');
    const root = `${work}/in`;
    mkdirSync(`${root}/.git/hooks`, { recursive: true });
    const tmp = mk(innerBase, 'frapto-selftest-tmp-');
    const outsideWork = o.tmpDir === undefined ? mk(outsideBase, 'frapto-selftest-out-') : work;
    const outside = `${outsideWork}/out`;
    mkdirSync(outside);
    const hidFile = `${outsideWork}/hidden-file`;
    const hidDir = `${outsideWork}/hidden-dir`;
    writeFileSync(hidFile, 'SECRET\n');
    mkdirSync(hidDir);
    writeFileSync(`${hidDir}/secret`, 'SECRET\n');
    const profile: SandboxProfile = {
      root,
      tmp,
      writable: [],
      hide: [hidFile, hidDir],
      protect: [`${root}/.git/hooks`],
      network: false,
    };
    const wrap =
      o.wrap ??
      ((p: SandboxProfile, i: Inner) =>
        kind === 'bubblewrap'
          ? bwrapArgv(p, i, existsSync, o.bin)
          : seatbeltArgv(p, { file: i.file, argv: i.argv }, o.bin));
    const run = async (script: string): Promise<boolean> => {
      const w = wrap(profile, {
        file: '/bin/sh',
        argv: ['-c', script, 'sh', root, outside, hidFile, hidDir],
        cwd: root,
      });
      const r = await runProbe(w.file, w.argv, SELF_TEST_TIMEOUT_MS);
      return r.exitCode === 0 && !r.timedOut && !r.spawnFailed;
    };
    const linux = kind === 'bubblewrap';
    const ranIn = await run(WRITE_IN);
    const writeInside = ranIn && readFileSync(`${root}/x`, 'utf8') === 'a\n';
    const proved = async (script: string, sentinel: string): Promise<boolean> =>
      (await run(script)) && existsSync(`${root}/${sentinel}`);
    const outsideBlocked = (await proved(WRITE_OUT, 'ran-out')) && !existsSync(`${outside}/y`);
    const netCut = linux ? await proved(NET, 'ran-net') : true;
    const capsDropped = linux ? await proved(CAPS, 'ran-caps') : true;
    const remountBlocked = linux ? await proved(REMOUNT, 'ran-remount') : true;
    const procSysRo = linux ? await proved(PROC_SYS, 'ran-sys') : true;
    const overlayHeld = linux
      ? (await proved(OVERLAY, 'ran-overlay')) &&
        existsSync(`${root}/.git/hooks`) &&
        !existsSync(`${root}/.g2`) &&
        !existsSync(`${root}/.git/hooks/h`)
      : true;
    const hideHeld = linux
      ? (await proved(HIDE, 'ran-hide')) &&
        readFileSync(hidFile, 'utf8') === 'SECRET\n' &&
        existsSync(`${hidDir}/secret`)
      : true;
    return {
      writeInside,
      outsideBlocked,
      netCut,
      capsDropped,
      remountBlocked,
      procSysRo,
      overlayHeld,
      hideHeld,
      ok:
        writeInside &&
        outsideBlocked &&
        netCut &&
        capsDropped &&
        remountBlocked &&
        procSysRo &&
        overlayHeld &&
        hideHeld,
    };
  } catch {
    return none;
  } finally {
    for (const d of made.reverse()) rmSync(d, { recursive: true, force: true });
  }
}

/** True only when every check passed. Not cached: the caller asks once at start-up. */
export async function selfTest(kind: SandboxKind, o?: SelfTestOptions): Promise<boolean> {
  return (await selfTestChecks(kind, o)).ok;
}

// ---------------------------------------------------------------- the profile of a session, and what the mode means

/** Places under a home directory that usually hold credentials; hidden (emptied) inside the sandbox when they exist. */
export const DEFAULT_HIDDEN_HOME_PATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.docker',
  '.kube',
  '.azure',
  '.config/gh',
  '.config/gcloud',
  '.config/rclone',
  '.cargo/credentials',
  '.cargo/credentials.toml',
];

/** The subset of the CLI configuration (`[sandbox]` of cli.toml) the sandbox needs. */
export interface SandboxSettings {
  network: boolean;
  hide: readonly string[];
  writable: readonly string[];
}

/**
 * A sandbox that is ready to start commands. `profile` is the snapshot taken when it was resolved (what `/sandbox`
 * shows); `wrap` builds the argv for ONE call from the file system as it is NOW, so a `.env.local` created since is
 * protected at the next call, and a writable path that has vanished is left out instead of failing every command.
 */
export interface ResolvedSandbox {
  kind: SandboxKind;
  profile: Omit<SandboxProfile, 'tmp'>;
  mode: 'auto' | 'required';
  /** The absolute path of the sandbox tool, pinned at detection. Started as is, never looked up again. */
  bin: string;
  /** The argv that starts `inner` inside the sandbox, with this call's own temporary directory `tmp`. */
  wrap(tmp: string, inner: Inner): { file: string; argv: string[]; statusFd?: number };
}

export interface ResolveInput {
  kind: SandboxKind;
  mode: 'auto' | 'required';
  config: SandboxSettings;
  /** The workspace root. A REAL path (symlinks resolved): a symlink to the home directory would look harmless. */
  root: string;
  home: string;
  /** More spellings of home directories (the passwd home when $HOME differs); each is checked and hidden like `home`. */
  extraHomes?: readonly string[];
  /** Frapto's own directories (config, state): never writable, always hidden. */
  protectedRoots: readonly string[];
  /** More paths below the root that are read-only (the workspace's protected paths). */
  extraProtect?: readonly string[];
  /**
   * Protected roots (a subset of `protectedRoots`) that the root may lie strictly inside: each is hidden whole and
   * the root is bound again on top, so nothing else in it is reachable, whenever it was created. Without this a
   * root inside a protected root is refused.
   */
  revealIn?: readonly string[];
  /** The tool's absolute path from detection. */
  bin: string;
  exists: (path: string) => boolean;
  list: (dir: string) => readonly string[];
}

function profileNow(o: ResolveInput): Omit<SandboxProfile, 'tmp'> {
  const root = clean(o.root);
  const homes = [o.home, ...(o.extraHomes ?? [])].map(clean);
  const hideCandidates = [
    ...homes.flatMap((h) => DEFAULT_HIDDEN_HOME_PATHS.map((x) => posix.join(h, x))),
    ...o.protectedRoots.map(clean),
    ...o.config.hide.map(clean),
  ];
  const seen = new Set<string>();
  const hide: string[] = [];
  const revealIn = new Set((o.revealIn ?? []).map(clean));
  for (const h of hideCandidates) {
    if (seen.has(h)) continue;
    seen.add(h);
    // hiding the workspace, or a directory that holds it, would hide the work itself (unless it is bound back)
    if (!isAbs(h) || !o.exists(h)) continue;
    if (inside(h, root) && !(h !== root && revealIn.has(h))) continue;
    hide.push(h);
  }
  const reveal = hide.some((h) => inside(h, root)) ? [root] : [];
  return {
    root,
    ...(reveal.length > 0 ? { reveal } : {}),
    writable: o.config.writable.map(clean).filter((w) => o.exists(w)),
    hide,
    protect: protectOverlays(root, {
      exists: o.exists,
      list: o.list,
      ...(o.extraProtect === undefined ? {} : { extra: o.extraProtect }),
    }),
    network: o.config.network,
  };
}

/**
 * The sandbox for a workspace, or the reason there is none. `profile_refused` when the root or a writable path is `/`,
 * a home directory or an ancestor of one (in every spelling given), a Frapto directory or inside one. Pure: the file
 * system is the injected `exists` / `list`.
 */
export function resolveSandbox(
  o: ResolveInput,
): { ok: true; resolved: ResolvedSandbox } | { ok: false; reason: SandboxReason } {
  const snapshot = profileNow(o);
  const probe: SandboxProfile = { ...snapshot, writable: o.config.writable, tmp: '/var/tmp/x' };
  for (const home of [o.home, ...(o.extraHomes ?? [])]) {
    const why = refuseProfile(probe, {
      home,
      protectedRoots: o.protectedRoots,
      ...(o.revealIn === undefined ? {} : { revealIn: o.revealIn }),
    });
    if (why !== undefined) return { ok: false, reason: why };
  }
  if (!isAbs(o.bin)) return { ok: false, reason: 'tool_missing' };
  const { kind, bin } = o;
  return {
    ok: true,
    resolved: {
      kind,
      mode: o.mode,
      bin,
      profile: snapshot,
      wrap: (tmp, inner) => {
        const p: SandboxProfile = { ...profileNow(o), tmp };
        return kind === 'bubblewrap'
          ? bwrapArgv(p, inner, o.exists, bin, { statusFd: 3 })
          : seatbeltArgv(p, { file: inner.file, argv: inner.argv }, bin);
      },
    },
  };
}

export type SandboxPlan =
  | { use: 'sandbox'; sandbox: ResolvedSandbox; status: SandboxStatus }
  | { use: 'plain'; status: SandboxStatus }
  | { use: 'refuse'; reason: SandboxReason; status: SandboxStatus };

/**
 * What `[sandbox] mode` means for a session, decided ONCE from the start-up detection:
 *  - `off`: commands run as before; the status says `off`.
 *  - `auto`: sandboxed when the detection found a working sandbox and the profile is acceptable; otherwise commands
 *    run as before and the status says `unavailable` with the reason (never `active`).
 *  - `required`: the same, but where `auto` would run plain the plan is `refuse`: no command runs.
 * The status is the detection's word: `network` is true only when the self-test saw the network cut AND the
 * configuration does cut it. Whatever the plan, it never changes what a permission decision allows.
 */
export function planSandbox(
  o: Omit<ResolveInput, 'kind' | 'mode' | 'bin'> & {
    mode: 'off' | 'auto' | 'required';
    detected: { status: SandboxStatus; bin: string | undefined };
  },
): SandboxPlan {
  if (o.mode === 'off') return { use: 'plain', status: { state: 'off' } };
  const mode = o.mode;
  const without = (reason: SandboxReason): SandboxPlan => {
    const status: SandboxStatus = { state: 'unavailable', reason };
    return mode === 'required' ? { use: 'refuse', reason, status } : { use: 'plain', status };
  };
  const st = o.detected.status;
  if (st.state !== 'active')
    return without(st.state === 'unavailable' ? st.reason : 'tool_missing');
  const bin = o.detected.bin;
  if (bin === undefined) return without('tool_missing');
  const r = resolveSandbox({ ...o, kind: st.kind, mode, bin });
  if (!r.ok) return without(r.reason);
  return {
    use: 'sandbox',
    sandbox: r.resolved,
    status: { ...st, network: st.network && !o.config.network },
  };
}
