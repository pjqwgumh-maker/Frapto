// SPDX-License-Identifier: Apache-2.0
// Usage: node scripts/check-notice.mjs <css-file-or-glob> [--notice <path>] [--require-match]
// --require-match: exit 1 when no CSS file matched (default: note on stderr, exit 0).
// Exits 1 when a font family declared in an @font-face of the given CSS files
// is not mentioned in NOTICE. font-family declarations outside @font-face
// (system font stacks) are ignored.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function globToRegExp(pattern) {
  // Single pass so the output of one replacement is never re-read by another.
  const re = pattern.replace(/\*\*\/|\*\*|\*|[.+^${}()|[\]\\?]/g, (tok) => {
    if (tok === '**/') return '(?:.*/)?';
    if (tok === '**') return '.*';
    if (tok === '*') return '[^/]*';
    return '\\' + tok;
  });
  return new RegExp('^' + re + '$');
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
  css = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const fam = /font-family\s*:\s*([^;}]+)/i.exec(m[1]);
    if (fam) families.add(fam[1].trim().replace(/^["']|["']$/g, ''));
  }
  return families;
}

function main(argv) {
  let notice = join(dirname(resolve(process.argv[1])), '..', 'NOTICE');
  const inputs = [];
  let requireMatch = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--notice') notice = argv[++i];
    else if (argv[i] === '--require-match') requireMatch = true;
    else inputs.push(argv[i]);
  }
  if (inputs.length === 0) {
    console.error('usage: check-notice.mjs <css-file-or-glob> [--notice <path>] [--require-match]');
    return 2;
  }
  const files = inputs.flatMap(expand);
  if (files.length === 0) {
    console.error('check-notice: no CSS files matched; nothing to check');
    return requireMatch ? 1 : 0;
  }
  const text = readFileSync(notice, 'utf8');
  const missing = new Set();
  for (const f of files) {
    for (const fam of fontFamilies(readFileSync(f, 'utf8'))) {
      // Substring match on purpose: "Schibsted Grotesk Variable" is covered by "Schibsted Grotesk".
      if (!text.includes(fam)) missing.add(`${fam} (in ${f})`);
    }
  }
  if (missing.size > 0) {
    for (const m of missing) console.error(`check-notice: font family missing from NOTICE: ${m}`);
    return 1;
  }
  return 0;
}

process.exitCode = main(process.argv.slice(2));
