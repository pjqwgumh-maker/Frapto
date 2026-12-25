// SPDX-License-Identifier: Apache-2.0
// Usage: node scripts/check-pins.mjs <package.json | glob>...
// Exits 1 unless every dependency in dependencies / devDependencies /
// optionalDependencies is an exact semver (1.2.3, 1.2.3-rc.1) or exactly
// `workspace:*`, and no manifest declares an install-time lifecycle script.
// Everything else is rejected: ranges (^ ~ >= x), tags (latest), npm: aliases,
// git / github: / file: / link: / URL specifiers, other workspace: forms.
import { readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepare'];
// No leading zeros in the numeric parts; prerelease identifiers per semver.
const NUM = '(?:0|[1-9]\\d*)';
const PRE = `(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const EXACT = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-${PRE}(?:\\.${PRE})*)?$`);

export function isPinned(spec) {
  return typeof spec === 'string' && (spec === 'workspace:*' || EXACT.test(spec));
}

export function checkManifest(manifest) {
  const problems = [];
  for (const field of DEP_FIELDS) {
    const deps = manifest[field];
    if (deps === undefined) continue;
    if (typeof deps !== 'object' || deps === null || Array.isArray(deps)) {
      problems.push(`${field} is not an object`);
      continue;
    }
    for (const [name, spec] of Object.entries(deps)) {
      if (!isPinned(spec)) {
        problems.push(`${field}.${name} = ${JSON.stringify(spec)} is not an exact version`);
      }
    }
  }
  const scripts = manifest.scripts;
  if (scripts && typeof scripts === 'object') {
    for (const hook of LIFECYCLE) {
      if (Object.hasOwn(scripts, hook)) problems.push(`scripts.${hook} is not allowed`);
    }
  }
  return problems;
}

// Minimal glob: `*` matches within one path segment; no other metacharacters.
function expand(pattern) {
  if (!pattern.includes('*')) return [pattern];
  const abs = isAbsolute(pattern);
  const segments = pattern.split('/').filter((s) => s !== '');
  let bases = [abs ? '/' : '.'];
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

function main(args) {
  if (args.length === 0) {
    console.error('usage: node scripts/check-pins.mjs <package.json | glob>...');
    return 1;
  }
  let failed = false;
  for (const pattern of args) {
    const files = expand(pattern);
    const found = [];
    for (const f of files) {
      try {
        readFileSync(resolve(f));
        found.push(f);
      } catch {
        if (!pattern.includes('*')) {
          console.error(`check-pins: cannot read ${f}`);
          failed = true;
        }
      }
    }
    if (pattern.includes('*') && found.length === 0) {
      console.error(`check-pins: no manifest matched ${pattern}`);
      failed = true;
    }
    for (const f of found) {
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(resolve(f), 'utf8'));
      } catch (err) {
        console.error(`check-pins: ${f}: invalid JSON (${err.message})`);
        failed = true;
        continue;
      }
      for (const p of checkManifest(manifest)) {
        console.error(`check-pins: ${f}: ${p}`);
        failed = true;
      }
    }
  }
  return failed ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
