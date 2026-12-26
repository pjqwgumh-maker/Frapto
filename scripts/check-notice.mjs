// SPDX-License-Identifier: Apache-2.0
// Usage: node scripts/check-notice.mjs [<css-file-or-glob>...] [--notice <path>] [--require-match]
//                                      [--cli-bundle <path to dist/frapto.mjs>]
// --require-match: exit 1 when no CSS file matched (default: note on stderr, exit 0).
// Exits 1 when a font family declared in an @font-face of the given CSS files
// is not mentioned in NOTICE. font-family declarations outside @font-face
// (system font stacks) are ignored.
// --cli-bundle: also exit 1 unless NOTICE names every third-party package (as "<name> <version>") that the built CLI
// bundle contains. The package list is read from the bundle itself, so a dependency that is added without a NOTICE
// entry fails here whoever forgot it.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { thirdPartyPackages } from './cli-bundle-lib.mjs';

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

// Package names and versions of the CLI bundle that NOTICE does not mention; `error` when the bundle cannot be used.
export function missingCliPackages(bundlePath, noticeText) {
  let bundle;
  try {
    bundle = readFileSync(bundlePath, 'utf8');
  } catch {
    return { error: `cannot read the CLI bundle ${bundlePath} (build it first: pnpm build:cli)` };
  }
  const packages = thirdPartyPackages(bundle);
  if (packages.length === 0) {
    return {
      error: `no third-party package found in ${bundlePath} (are its module comments gone?)`,
    };
  }
  const missing = [];
  for (const p of packages) {
    if (p.version === null) {
      return { error: `cannot tell the version of ${p.name} (${p.dir}) from its path` };
    }
    if (!noticeText.includes(`${p.name} ${p.version}`)) missing.push(`${p.name} ${p.version}`);
  }
  return { missing };
}

function main(argv) {
  let notice = join(dirname(resolve(process.argv[1])), '..', 'NOTICE');
  const inputs = [];
  let requireMatch = false;
  let cliBundle;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--notice') notice = argv[++i];
    else if (argv[i] === '--require-match') requireMatch = true;
    else if (argv[i] === '--cli-bundle') cliBundle = argv[++i];
    else inputs.push(argv[i]);
  }
  if (inputs.length === 0 && cliBundle === undefined) {
    console.error(
      'usage: check-notice.mjs [<css-file-or-glob>...] [--notice <path>] [--require-match] [--cli-bundle <frapto.mjs>]',
    );
    return 2;
  }
  const files = inputs.flatMap(expand);
  if (files.length === 0 && inputs.length > 0) {
    console.error('check-notice: no CSS files matched; nothing to check');
    if (requireMatch) return 1;
  }
  const text = readFileSync(notice, 'utf8');
  let failed = false;
  if (cliBundle !== undefined) {
    const r = missingCliPackages(cliBundle, text);
    if (r.error) {
      console.error(`check-notice: ${r.error}`);
      failed = true;
    } else {
      for (const m of r.missing) {
        console.error(`check-notice: CLI package missing from NOTICE: ${m}`);
        failed = true;
      }
    }
  }
  const missing = new Set();
  for (const f of files) {
    for (const fam of fontFamilies(readFileSync(f, 'utf8'))) {
      // Substring match on purpose: "Schibsted Grotesk Variable" is covered by "Schibsted Grotesk".
      if (!text.includes(fam)) missing.add(`${fam} (in ${f})`);
    }
  }
  if (missing.size > 0) {
    for (const m of missing) console.error(`check-notice: font family missing from NOTICE: ${m}`);
    failed = true;
  }
  return failed ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
