// SPDX-License-Identifier: Apache-2.0
// Pure helpers for scripts/check-pins.mjs (import-safe: no side effects).
//
// Policy: every version a workspace can make pnpm resolve must be exact. That
// covers dependencies, devDependencies, optionalDependencies and
// peerDependencies (these workspaces are private, and pnpm's auto-install-peers
// would otherwise pull a floating version), plus the overrides / resolutions /
// pnpm.overrides *values*. bundleDependencies is refused (it bypasses the
// lockfile) and so are install-time lifecycle scripts.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const BUNDLE_FIELDS = ['bundleDependencies', 'bundledDependencies'];
const LIFECYCLE = [
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
  'prepublish',
];
// No leading zeros in the numeric parts; prerelease identifiers per semver.
const NUM = '(?:0|[1-9]\\d*)';
const PRE = `(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const EXACT = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-${PRE}(?:\\.${PRE})*)?$`);

export function isPinned(spec) {
  return typeof spec === 'string' && (spec === 'workspace:*' || EXACT.test(spec));
}

function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// Override values: exact versions only (the key may carry a range selector such
// as "foo@<2"). npm-style nested objects are checked recursively.
function checkOverrides(label, value, problems) {
  if (!isObject(value)) {
    problems.push(`${label} is not an object`);
    return;
  }
  for (const [name, spec] of Object.entries(value)) {
    if (isObject(spec)) checkOverrides(`${label}.${name}`, spec, problems);
    else if (!isPinned(spec)) {
      problems.push(`${label}.${name} = ${JSON.stringify(spec)} is not an exact version`);
    }
  }
}

export function checkManifest(manifest) {
  const problems = [];
  for (const field of DEP_FIELDS) {
    const deps = manifest[field];
    if (deps === undefined) continue;
    if (!isObject(deps)) {
      problems.push(`${field} is not an object`);
      continue;
    }
    for (const [name, spec] of Object.entries(deps)) {
      if (!isPinned(spec)) {
        problems.push(`${field}.${name} = ${JSON.stringify(spec)} is not an exact version`);
      }
    }
  }
  for (const [label, value] of [
    ['overrides', manifest.overrides],
    ['resolutions', manifest.resolutions],
    ['pnpm.overrides', isObject(manifest.pnpm) ? manifest.pnpm.overrides : undefined],
  ]) {
    if (value !== undefined) checkOverrides(label, value, problems);
  }
  for (const field of BUNDLE_FIELDS) {
    if (Object.hasOwn(manifest, field)) problems.push(`${field} is not allowed`);
  }
  const scripts = manifest.scripts;
  if (isObject(scripts)) {
    for (const hook of LIFECYCLE) {
      if (Object.hasOwn(scripts, hook)) problems.push(`scripts.${hook} is not allowed`);
    }
  }
  return problems;
}

// Minimal glob: `*` matches within one path segment; no other metacharacters.
// Separators may be `/` or `\` (Windows: UNVERIFIED, never run there).
export function expand(pattern) {
  const norm = pattern.replace(/\\/g, '/');
  if (!norm.includes('*')) return [pattern];
  const drive = process.platform === 'win32' ? /^[A-Za-z]:\//.exec(norm) : null;
  const rest = drive ? norm.slice(drive[0].length) : norm;
  const segments = rest.split('/').filter((s) => s !== '');
  let bases = [drive ? drive[0] : isAbsolute(norm) ? '/' : '.'];
  for (const [i, seg] of segments.entries()) {
    const last = i === segments.length - 1;
    const next = [];
    for (const base of bases) {
      if (!seg.includes('*')) {
        next.push(join(base, seg));
        continue;
      }
      const re = new RegExp(
        '^' + seg.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[^/]*') + '$',
      );
      let entries = [];
      try {
        entries = readdirSync(base, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (re.test(e.name) && (last || e.isDirectory())) next.push(join(base, e.name));
      }
    }
    bases = next;
  }
  return bases.sort();
}

// pnpm-workspace.yaml is read with a deliberately tiny parser: the `packages:`
// list of `- glob` items. Keys that would change what gets resolved (overrides,
// catalog, catalogs) are refused rather than half-understood.
export function workspaceGlobs(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  for (const key of ['overrides', 'catalog', 'catalogs']) {
    if (lines.some((l) => l.startsWith(`${key}:`))) {
      throw new Error(`pnpm-workspace.yaml: \`${key}:\` is not supported by check-pins`);
    }
  }
  const start = lines.findIndex((l) => /^packages:\s*$/.test(l));
  if (start === -1) throw new Error('pnpm-workspace.yaml: no `packages:` list found');
  const globs = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const m = /^\s+-\s+(?:"([^"]+)"|'([^']+)'|([^\s#]+))\s*(?:#.*)?$/.exec(line);
    if (!m) break; // next top-level key
    globs.push(m[1] ?? m[2] ?? m[3]);
  }
  if (globs.length === 0) throw new Error('pnpm-workspace.yaml: `packages:` list is empty');
  return globs;
}

// Manifest patterns for a repository root: its own package.json plus
// `<glob>/package.json` for every workspace glob.
export function defaultPatterns(cwd) {
  const file = join(cwd, 'pnpm-workspace.yaml');
  if (!existsSync(file)) throw new Error(`cannot read ${file}`);
  const globs = workspaceGlobs(readFileSync(file, 'utf8'));
  return ['package.json', ...globs.map((g) => `${g.replace(/\/+$/, '')}/package.json`)];
}

// allowEmptyGlobs: a glob that matches nothing is fine (derived workspace globs may
// point at a directory with no packages yet); for explicit arguments it is an error.
export function checkPatterns(patterns, cwd, report, { allowEmptyGlobs = false } = {}) {
  let failed = false;
  for (const pattern of patterns) {
    const globbing = pattern.includes('*');
    const files = expand(isAbsolute(pattern) ? pattern : join(cwd, pattern));
    const found = [];
    for (const f of files) {
      try {
        readFileSync(resolve(f));
        found.push(f);
      } catch {
        if (!globbing) {
          report(`check-pins: cannot read ${pattern}`);
          failed = true;
        }
      }
    }
    if (globbing && found.length === 0 && !allowEmptyGlobs) {
      report(`check-pins: no manifest matched ${pattern}`);
      failed = true;
    }
    for (const f of found) {
      const shown = f.startsWith(cwd + '/') ? f.slice(cwd.length + 1) : f;
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(resolve(f), 'utf8'));
      } catch (err) {
        report(`check-pins: ${shown}: invalid JSON (${err.message})`);
        failed = true;
        continue;
      }
      for (const p of checkManifest(manifest)) {
        report(`check-pins: ${shown}: ${p}`);
        failed = true;
      }
    }
  }
  return !failed;
}
