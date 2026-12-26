// SPDX-License-Identifier: Apache-2.0
//
// Paths in shell text, read the way the shell would (as far as text allows). The permission engine cannot run a
// command to find out what it touches, so for every word of a command it works out WHERE that word points:
// `~`, `$HOME`, relative words (against the directory the command starts in, followed through `cd`), quote
// splitting (`permis""sions.toml`), `..`, and wildcards. A wildcard word is matched, element by element, against
// the protected locations (relay token, Frapto settings, credential directories, /proc ...): `cat
// ~/.local/*/frapto/run/*` reaches `~/.local/share/frapto/run/relay.json` whatever the glob is spelled like.
//
// This module is the pure part (no I/O, no state): resolving a word and comparing it with locations. The walk
// over segments, wrappers and `sh -c` strings is in destructive.ts. Limits are written down in docs/cli.md: it is
// still TEXT, so a path built by a program at run time is not seen.

/** An expansion the text cannot resolve (`$X`, `$(..)`, a backtick), in place inside a word. */
export const UNKNOWN = '\u0001';

const WILDCARD = /[*?[\u0001]/;
export const hasWildcard = (s: string): boolean => WILDCARD.test(s);

// ---------------------------------------------------------------------------------------------- wildcards

/**
 * Does the wildcard element `pat` (`*` any run, `?` and `[..]` one character, case-insensitive) match `text`?
 * The classic two-pointer match with one backtrack point: O(pattern x text), no regular expression, and runs of
 * `*` are one star, so a hostile element cannot make it slow.
 */
export function wildcardMatches(pat: readonly string[], text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    const c = pat[p];
    if (c === '*') {
      star = p++;
      mark = t;
    } else if (c !== undefined && (c === '?' || c === text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (pat[p] === '*') p++;
  return p === pat.length;
}

/** One path element of a word as a wildcard pattern: `?` and `[..]` are one character, runs of `*` one star. */
export function wildcardTokens(el: string): { tokens: string[]; literals: number } {
  const tokens: string[] = [];
  let literals = 0;
  for (let i = 0; i < el.length; i++) {
    const ch = el[i] as string;
    if (ch === '*' || ch === UNKNOWN) {
      if (tokens[tokens.length - 1] !== '*') tokens.push('*');
    } else if (ch === '?') tokens.push('?');
    else if (ch === '[') {
      const close = el.indexOf(']', i + 2);
      if (close > 0) {
        tokens.push('?');
        i = close;
      } else {
        tokens.push('[');
        literals++;
      }
    } else {
      tokens.push(ch.toLowerCase());
      literals++;
    }
  }
  return { tokens, literals };
}

/**
 * Could the element `pat` (maybe with wildcards) be the name `name`? A leading dot is matched only by a literal
 * dot, as the shell does (`*` never lists `.local`), unless `dotglob` is on or the element holds an expansion we
 * cannot see (it may well produce a dotted name).
 */
function elementMatches(pat: string, name: string, dotglob: boolean): boolean {
  if (name === '*') return true;
  if (!WILDCARD.test(pat)) return pat.toLowerCase() === name.toLowerCase();
  const { tokens } = wildcardTokens(pat);
  if (name.startsWith('.') && !dotglob && !pat.includes(UNKNOWN) && tokens[0] !== '.') return false;
  return wildcardMatches(tokens, name.toLowerCase());
}

// ---------------------------------------------------------------------------------------------- resolving

export interface Resolved {
  /** Absolute path elements; an element may hold wildcards or UNKNOWN. */
  elems: string[];
  /** The word starts with something we cannot resolve (`$DIR/x`, `$(pwd)/x`, a relative word with no known cwd). */
  unknownBase: boolean;
}

export const MAX_ELEMS = 64;
export const MAX_WORD = 400;

export const splitPath = (p: string): string[] => p.split('/').filter((e) => e !== '' && e !== '.');

const SUBSTITUTION = /\$\([^)]*\)?|`[^`]*`?|\$\{[^}]*\}?|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?$!-]/g;

export interface BaseDirs {
  /** Home directories, the first is what `~` means. */
  homes: string[][];
  /** Where the command starts (elements), `null` when it cannot be told. */
  cwd: string[] | null;
}

/**
 * Where does this word point? `null` when it is not a path (an option, an empty word). `cwd` is where relative
 * words start (`null`: unknown, so a relative word has an unknown base).
 */
export function resolveWord(word: string, base: BaseDirs, cwd: string[] | null): Resolved | null {
  let w = word;
  if (w === '') return null;
  if (w.startsWith('-')) {
    // `--file=/x`: the value is the path; a bare option is not
    const eq = w.indexOf('=');
    if (!w.startsWith('--') || eq < 0) return null;
    w = w.slice(eq + 1);
    if (w === '') return null;
  }
  if (w.length > MAX_WORD) return { elems: [UNKNOWN], unknownBase: true };
  let prefix: string[] | undefined;
  let unknownBase = false;
  let rest = w;
  const lead = /^(~|\$HOME|\$\{HOME\}|\$PWD|\$\{PWD\})(?=\/|$)/.exec(w);
  if (lead !== null) {
    const v = lead[1] as string;
    if (v === '~' || v.includes('HOME')) prefix = base.homes[0];
    else prefix = cwd ?? undefined;
    if (prefix === undefined) unknownBase = true;
    rest = w.slice(v.length);
  } else if (w.startsWith('~')) {
    // `~user`, `~+`, `~-`: somebody's home, or a directory we cannot name
    unknownBase = true;
  }
  rest = rest.replace(SUBSTITUTION, UNKNOWN).replace(/[$`]/g, UNKNOWN);
  const absolute = prefix !== undefined || rest.startsWith('/');
  let stack: string[];
  if (prefix !== undefined) stack = [...prefix];
  else if (rest.startsWith('/')) stack = [];
  else if (cwd !== null && !unknownBase) stack = [...cwd];
  else {
    unknownBase = true;
    stack = [];
  }
  // `$DIR/x`: the first element is something we cannot see, so we do not know where the word points
  if (!absolute && (rest.split('/')[0] as string).includes(UNKNOWN)) unknownBase = true;
  for (const el of rest.split('/')) {
    if (el === '' || el === '.') continue;
    if (el === '..') {
      const top = stack[stack.length - 1];
      if (top !== undefined && WILDCARD.test(top)) return { elems: [UNKNOWN], unknownBase: true };
      stack.pop();
      continue;
    }
    stack.push(el);
    if (stack.length > MAX_ELEMS) return { elems: [UNKNOWN], unknownBase: true };
  }
  return { elems: stack, unknownBase };
}

// ---------------------------------------------------------------------------------------------- locations

export type Reach = 'at' | 'under' | 'ancestor';

/**
 * How does the path `elems` (wildcards allowed) relate to the location `loc` (absolute elements; one may be `*`)?
 * `under`: it is, or can be, the location or something below it. `ancestor`: it is a directory above the
 * location (so a recursive command started there reaches it). undefined: unrelated.
 */
export function reach(
  elems: readonly string[],
  loc: readonly string[],
  dotglob: boolean,
): Reach | undefined {
  const globstar = elems.indexOf('**');
  const e = globstar >= 0 ? elems.slice(0, globstar) : elems;
  const n = Math.min(e.length, loc.length);
  for (let i = 0; i < n; i++) {
    if (!elementMatches(e[i] as string, loc[i] as string, dotglob)) return undefined;
  }
  if (globstar >= 0 || e.length >= loc.length) return 'under';
  return 'ancestor';
}

/** Reads of these (and nothing else under /proc) are harmless: the machine's own facts, no process memory or environment. */
const PROC_HARMLESS = new Set(['cpuinfo', 'meminfo', 'version', 'loadavg', 'uptime', 'stat']);

export interface Location {
  elems: string[];
}

export function toLocations(paths: readonly string[]): Location[] {
  const out: Location[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (!p.startsWith('/')) continue;
    const elems = splitPath(p);
    const key = elems.join('/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ elems });
  }
  return out;
}

/** Locations that are protected whatever the configuration says: credentials under each home, Frapto's own state, system files. */
export function defaultLocations(homes: readonly string[][], uid: number | undefined): Location[] {
  const rel = [
    '.ssh',
    '.aws',
    '.azure',
    '.gnupg',
    '.kube',
    '.netrc',
    '.git-credentials',
    '.pgpass',
    '.pypirc',
    '.npmrc',
    '.s3cfg',
    '.vault-token',
    '.password-store',
    '.docker/config.json',
    '.config/gcloud',
    '.config/gh',
    '.config/frapto',
    '.local/share/frapto',
    '.local/state/frapto',
    'Library/Application Support/Frapto',
    'AppData/Roaming/Frapto',
    'AppData/Local/Frapto',
  ];
  const out: Location[] = [];
  for (const h of homes) for (const r of rel) out.push({ elems: [...h, ...splitPath(r)] });
  const abs = [
    '/proc',
    '/sys',
    '/dev/fd',
    '/dev/mem',
    '/dev/kmem',
    '/dev/port',
    '/dev/kcore',
    uid !== undefined ? `/run/user/${uid}/frapto` : '/run/user/*/frapto',
    '/run/user/*/frapto',
  ];
  for (const p of abs) out.push({ elems: splitPath(p) });
  return out;
}

/** Is this path (a command word or a redirect target) in, or able to reach, a protected location? */
export function reachesProtected(
  elems: readonly string[],
  locs: readonly Location[],
  recursive: boolean,
  dotglob: boolean,
): boolean {
  for (const loc of locs) {
    const r = reach(elems, loc.elems, dotglob);
    if (r === undefined) continue;
    if (r === 'ancestor') {
      if (recursive) return true;
      continue;
    }
    if (loc.elems.length === 1 && loc.elems[0] === 'proc' && r === 'under') {
      const name = elems[1];
      if (elems.length === 2 && name !== undefined && PROC_HARMLESS.has(name.toLowerCase()))
        continue;
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------- the workspace

export function isUnder(elems: readonly string[], root: readonly string[]): boolean {
  if (elems.length < root.length) return false;
  for (let i = 0; i < root.length; i++) {
    if ((elems[i] as string).toLowerCase() !== (root[i] as string).toLowerCase()) return false;
  }
  // an element that may be anything, inside the part that names the workspace, proves nothing
  return !elems.slice(0, root.length).some((e) => WILDCARD.test(e));
}

const DEVICES_OK = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', '/dev/stdin']);
export const isHarmlessDevice = (elems: readonly string[]): boolean =>
  DEVICES_OK.has(`/${elems.join('/')}`);

// ---------------------------------------------------------------------------------------- script config

/**
 * Files a WRITE to which changes what a later command does (`npm test` runs the "test" script of package.json).
 * Matched on the base name, ignoring case. (The file tools use the same list.)
 */
const SCRIPT_CONFIG_NAMES = new RegExp(
  '^(?:package\\.json|makefile|gnumakefile|justfile|taskfile\\.ya?ml|rakefile|gemfile|pyproject\\.toml|setup\\.py|' +
    'setup\\.cfg|tox\\.ini|noxfile\\.py|conftest\\.py|cargo\\.toml|build\\.rs|dockerfile.*|' +
    'docker-compose.*\\.ya?ml|\\.gitmodules|\\.gitattributes|lefthook\\.yml|\\.gitlab-ci\\.yml|jenkinsfile|' +
    'azure-pipelines\\.yml)$',
  'i',
);
const SCRIPT_CONFIG_DIRS = new Set(['.devcontainer', '.circleci']);
/** The same names spelled out, for matching a wildcard element against them. */
const SCRIPT_CONFIG_LITERALS = [
  'package.json',
  'makefile',
  'gnumakefile',
  'justfile',
  'taskfile.yml',
  'taskfile.yaml',
  'rakefile',
  'gemfile',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'tox.ini',
  'noxfile.py',
  'conftest.py',
  'cargo.toml',
  'build.rs',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  '.gitmodules',
  '.gitattributes',
  'lefthook.yml',
  '.gitlab-ci.yml',
  'jenkinsfile',
  'azure-pipelines.yml',
];

export function isScriptConfigPath(path: string): boolean {
  const posix = path.replace(/\\/g, '/');
  const base = posix.slice(posix.lastIndexOf('/') + 1);
  if (SCRIPT_CONFIG_NAMES.test(base)) return true;
  return posix.split('/').some((part) => SCRIPT_CONFIG_DIRS.has(part.toLowerCase()));
}

/** Could this path (wildcards allowed) name a script-config file? */
export function couldBeScriptConfig(elems: readonly string[]): boolean {
  if (elems.some((e) => SCRIPT_CONFIG_DIRS.has(e.toLowerCase()))) return true;
  const last = elems[elems.length - 1];
  if (last === undefined) return false;
  if (!WILDCARD.test(last)) return SCRIPT_CONFIG_NAMES.test(last);
  const { tokens, literals } = wildcardTokens(last);
  if (literals < 3) return false;
  return SCRIPT_CONFIG_LITERALS.some((n) => wildcardMatches(tokens, n));
}
