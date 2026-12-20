// SPDX-License-Identifier: Apache-2.0
// Usage: node scripts/check-notice.mjs <css-file-or-glob> [--notice <path>]
// Exits 1 when a font family declared in an @font-face of the given CSS files
// is not mentioned in NOTICE. font-family declarations outside @font-face
// (system font stacks) are ignored.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

function globToRegExp(pattern) {
  const esc = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    '^' +
      esc
        .replace(/\*\*\//g, '(?:.*/)?')
        .replace(/\*\*/g, '.*')
        .replace(/\*/g, '[^/]*') +
      '$',
  );
}

function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

export function expand(arg) {
  if (!arg.includes('*')) return [arg];
  const firstWild = arg.split('/').findIndex((s) => s.includes('*'));
  const base = arg.split('/').slice(0, firstWild).join('/') || '.';
  const re = globToRegExp(arg.replace(/^\.\//, ''));
  return walk(base).filter((f) => re.test(f.replace(/^\.\//, '')));
}

export function fontFamilies(css) {
  const families = new Set();
  for (const m of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const fam = /font-family\s*:\s*([^;}]+)/i.exec(m[1]);
    if (fam) families.add(fam[1].trim().replace(/^["']|["']$/g, ''));
  }
  return families;
}

function main(argv) {
  let notice = join(dirname(resolve(process.argv[1])), '..', 'NOTICE');
  const inputs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--notice') notice = argv[++i];
    else inputs.push(argv[i]);
  }
  if (inputs.length === 0) {
    console.error('usage: check-notice.mjs <css-file-or-glob> [--notice <path>]');
    return 2;
  }
  const files = inputs.flatMap(expand);
  if (files.length === 0) {
    console.error('check-notice: no CSS files matched; nothing to check');
    return 0;
  }
  const text = readFileSync(notice, 'utf8');
  const missing = new Set();
  for (const f of files) {
    for (const fam of fontFamilies(readFileSync(f, 'utf8'))) {
      if (!text.includes(fam)) missing.add(`${fam} (in ${basename(f)})`);
    }
  }
  if (missing.size > 0) {
    for (const m of missing) console.error(`check-notice: font family missing from NOTICE: ${m}`);
    return 1;
  }
  return 0;
}

process.exitCode = main(process.argv.slice(2));
