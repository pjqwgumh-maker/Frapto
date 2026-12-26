// SPDX-License-Identifier: Apache-2.0
// Usage: node scripts/collect-cli-licenses.mjs [--check] [--root <repo>] [--app <apps/cli>]
// Writes (or, with --check, verifies and exits 1 when stale) the licence documents of the Frapto CLI from the built
// bundle `<app>/dist/frapto.mjs`:
//   <app>/THIRD_PARTY_LICENSES.txt  every third-party package in the bundle: name, version, SPDX licence, lockfile
//                                   integrity, licence text and NOTICE text. Shipped in the npm package.
//   <app>/NOTICE                    Apache NOTICE of the package: Frapto header + the generated package list.
//   <root>/NOTICE                   the repository NOTICE: its hand-written part + the same generated package list.
// Which packages are in the bundle is read from the bundle itself (see cli-bundle-lib.mjs), never from the manifest
// (a manifest also lists dev-only and type-only packages), and each one is checked against pnpm-lock.yaml and against
// the installed package.json. Anything unknown fails the run and nothing is written: a licence file with a gap is
// worse than none.
//
// Policy: only the SPDX ids in ALLOWED_LICENSES. An OR expression takes its first allowed side and records it; AND
// needs every side allowed; WITH (exceptions), unknown ids, "SEE LICENSE IN", UNLICENSED and a missing field fail.
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEPARATOR, cmp, listedPackages, thirdPartyPackages } from './cli-bundle-lib.mjs';

export { listedPackages };

/** Allowed SPDX ids, in the order an OR expression prefers them. */
export const ALLOWED_LICENSES = [
  'MIT',
  'ISC',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  '0BSD',
];

const MIT_TEMPLATE = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

/**
 * Packages that ship no licence file. Keyed by the exact `name@version`: a new version is not covered and fails until
 * someone has looked at it again. The override must name the licence the package.json declares.
 */
export const LICENSE_OVERRIDES = {
  'yoga-layout@3.2.1': {
    license: 'MIT',
    source:
      'https://github.com/facebook/yoga (LICENSE at the repository root; the npm package ships no licence file, its package.json declares MIT, author "Meta Open Source")',
    text: MIT_TEMPLATE('Meta Platforms, Inc. and affiliates.'),
  },
};

// --- SPDX expressions -----------------------------------------------------------------------------------------------

function tokenize(expr) {
  return expr.match(/\(|\)|[^\s()]+/g) ?? [];
}

/**
 * Evaluates an SPDX licence expression against the allow-list.
 * `{ ok: true, chosen }` (the licence this package is used under) or `{ ok: false, reason }`.
 */
export function chooseLicense(expr, allowed = ALLOWED_LICENSES) {
  const canon = new Map(allowed.map((id) => [id.toLowerCase(), id]));
  const tokens = tokenize(String(expr ?? ''));
  let pos = 0;
  const fail = (reason) => {
    throw new Error(reason);
  };
  function atom() {
    const t = tokens[pos++];
    if (t === undefined) fail('unexpected end of the expression');
    if (t === '(') {
      const v = or();
      if (tokens[pos++] !== ')') fail('missing ")"');
      return v;
    }
    if (t === ')' || /^(AND|OR|WITH)$/i.test(t)) fail(`unexpected "${t}"`);
    if (/^with$/i.test(tokens[pos] ?? '')) {
      pos += 2; // WITH <exception>
      return { ok: false, reason: `a license exception ("${t} WITH ...") is not allowed` };
    }
    const id = canon.get(t.toLowerCase());
    return id
      ? { ok: true, chosen: id }
      : { ok: false, reason: `"${t}" is not an allowed license` };
  }
  function and() {
    let v = atom();
    while (/^and$/i.test(tokens[pos] ?? '')) {
      pos++;
      const r = atom();
      v =
        v.ok && r.ok
          ? { ok: true, chosen: `${v.chosen} AND ${r.chosen}` }
          : { ok: false, reason: v.ok ? r.reason : v.reason };
    }
    return v;
  }
  function or() {
    let v = and();
    while (/^or$/i.test(tokens[pos] ?? '')) {
      pos++;
      const r = and();
      if (!v.ok && r.ok)
        v = r; // the first allowed side wins; a later side never replaces an allowed one
      else if (!v.ok) v = { ok: false, reason: `${v.reason}; ${r.reason}` };
    }
    return v;
  }
  try {
    const v = or();
    if (pos < tokens.length) fail(`unexpected "${tokens[pos]}"`);
    return v.ok ? { ok: true, chosen: v.chosen } : { ok: false, reason: v.reason };
  } catch (e) {
    return {
      ok: false,
      reason: `cannot read the expression ${JSON.stringify(expr)}: ${e.message}`,
    };
  }
}

/** The licence expression a package.json declares, in SPDX form, or undefined. */
export function declaredLicense(manifest) {
  const l = manifest.license;
  if (typeof l === 'string' && l.trim() !== '') return l.trim();
  if (l && typeof l === 'object' && typeof l.type === 'string') return l.type;
  if (Array.isArray(manifest.licenses) && manifest.licenses.length > 0) {
    const types = manifest.licenses.map((x) => (typeof x === 'string' ? x : x?.type));
    if (types.every((t) => typeof t === 'string' && t !== '')) {
      // The old `licenses` array meant "any of these"; it is read as "all of these" so that it fails closed.
      return types.length === 1 ? types[0] : types.map((t) => `(${t})`).join(' AND ');
    }
  }
  return undefined;
}

// --- reading the packages -------------------------------------------------------------------------------------------

const LICENSE_FILE = /^(?:licen[cs]e|licen[cs]es|copying|unlicense)(?:[-._].*)?$/i;
const NOTICE_FILE = /^notice(?:[-._].*)?$/i;
const MAX_TEXT = 512 * 1024;

function readRegular(path) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > MAX_TEXT) return undefined;
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').replace(/\s+$/, '') + '\n';
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `{ integrity }` of `name@version` in the lockfile's `packages:` section, or undefined when it is not there. */
function lockEntry(lockText, name, version) {
  const start = lockText.indexOf('\npackages:\n');
  if (start < 0) return undefined;
  const end = lockText.indexOf('\nsnapshots:\n', start);
  const section = lockText.slice(start, end < 0 ? undefined : end);
  const key = `${escapeRe(name)}@${escapeRe(version)}`;
  const m = new RegExp(`^  '?${key}'?:\\n((?:    .*\\n)+)`, 'm').exec(section);
  if (!m) return undefined;
  return { integrity: /integrity: (sha\d+-[^,}\s]+)/.exec(m[1])?.[1] };
}

/**
 * The third-party packages of a bundle, with licence data: `{ packages, problems }`. `appDir` is the directory the
 * bundler's module paths are relative to.
 */
export function collectPackages({ bundleText, appDir, lockText, overrides = LICENSE_OVERRIDES }) {
  const problems = [];
  const found = thirdPartyPackages(bundleText);
  if (found.length === 0) {
    return {
      packages: [],
      problems: ['no third-party package found in the bundle (are its module comments gone?)'],
    };
  }
  const byId = new Map();
  for (const p of found) {
    const dir = resolve(appDir, p.dir);
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    } catch (e) {
      problems.push(
        `${p.name}${p.version ? `@${p.version}` : ''}: cannot read ${p.dir}/package.json (${e.code ?? e.message})`,
      );
      continue;
    }
    const version = manifest.version;
    const id = `${p.name}@${version}`;
    if (manifest.name !== p.name) {
      problems.push(
        `${id}: the installed package.json is named ${JSON.stringify(manifest.name)}, the bundle says ${p.name}`,
      );
      continue;
    }
    if (p.version !== null && p.version !== version) {
      problems.push(
        `${p.name}: the installed version ${version} differs from the one pnpm laid out (${p.version}); the install is not what the lockfile says`,
      );
      continue;
    }
    if (byId.has(id)) continue;
    const lock = lockEntry(lockText, p.name, version);
    if (!lock) {
      problems.push(
        `${id}: not in the lockfile (pnpm-lock.yaml); the bundle contains something that was not installed from it`,
      );
      continue;
    }
    const declared = declaredLicense(manifest);
    if (declared === undefined) {
      problems.push(`${id}: no license declared in package.json (unknown license)`);
      continue;
    }
    const choice = chooseLicense(declared);
    if (!choice.ok) {
      problems.push(`${id}: license ${JSON.stringify(declared)} is not allowed: ${choice.reason}`);
      continue;
    }
    const texts = [];
    const notices = [];
    for (const name of readdirSync(dir).sort(cmp)) {
      if (!LICENSE_FILE.test(name) && !NOTICE_FILE.test(name)) continue;
      const text = readRegular(join(dir, name));
      if (text === undefined) continue;
      (NOTICE_FILE.test(name) ? notices : texts).push({ file: name, text });
    }
    if (texts.length === 0) {
      const o = overrides[id];
      if (!o) {
        problems.push(
          `${id}: no license text file in the package (and no override); add an override only after reading the upstream licence`,
        );
        continue;
      }
      if (o.license !== declared && o.license !== choice.chosen) {
        problems.push(
          `${id}: the override says ${o.license} but package.json declares ${declared}; review the override`,
        );
        continue;
      }
      texts.push({ file: 'LICENSE', text: o.text, source: o.source });
    }
    let clean = true;
    for (const t of [...texts, ...notices]) {
      if (/^={40,}$/m.test(t.text)) {
        problems.push(
          `${id}: ${t.file} contains a line of "=" that would break THIRD_PARTY_LICENSES.txt`,
        );
        clean = false;
      }
    }
    if (!clean) continue;
    byId.set(id, {
      name: p.name,
      version,
      declared,
      chosen: choice.chosen,
      integrity: lock.integrity,
      texts,
      notices,
    });
  }
  const packages = [...byId.values()].sort(
    (a, b) => cmp(a.name, b.name) || cmp(a.version, b.version),
  );
  return { packages, problems };
}

// --- rendering ------------------------------------------------------------------------------------------------------

const RULE = '-'.repeat(80);

export function renderThirdParty(packages) {
  const out = [
    'Third-party software in the Frapto CLI (npm package "frapto")',
    '',
    'dist/frapto.mjs is one file that contains the packages below, built from the exact versions in',
    'pnpm-lock.yaml. Frapto itself is licensed under the Apache License, Version 2.0 (see LICENSE).',
    'Each entry gives the package, the licence it is used under, the lockfile integrity of the tarball it',
    'came from, the licence text and, where the package has one, its NOTICE text.',
    'Generated by scripts/collect-cli-licenses.mjs from the built bundle; do not edit.',
    '',
    `${packages.length} packages.`,
    '',
  ];
  for (const p of packages) {
    out.push(SEPARATOR, `${p.name}@${p.version}`);
    out.push(
      p.chosen === p.declared
        ? `License: ${p.chosen}`
        : `License: ${p.chosen} (declared: ${p.declared})`,
    );
    if (p.integrity) out.push(`Integrity: ${p.integrity}`);
    for (const t of [...p.texts, ...p.notices]) {
      out.push(RULE, t.file);
      if (t.source) out.push(`(not shipped in the npm package; text from ${t.source})`);
      out.push(RULE, t.text.replace(/\n$/, ''));
    }
    out.push('');
  }
  return out.join('\n');
}

export const NOTICE_BEGIN =
  '==== BEGIN GENERATED: Frapto CLI third-party packages (scripts/collect-cli-licenses.mjs) ====';
export const NOTICE_END = '==== END GENERATED ====';

export function renderNoticeBlock(packages) {
  return [
    NOTICE_BEGIN,
    'Frapto CLI (apps/cli, the npm package "frapto")',
    '',
    'The CLI is one bundled file, dist/frapto.mjs. It contains the following third-party packages',
    '(name, version, licence it is used under). The full licence texts are in THIRD_PARTY_LICENSES.txt,',
    'which is shipped with the package; NOTICE texts of the packages are included there as well.',
    '',
    ...packages.map((p) => `  ${p.name} ${p.version} (${p.chosen})`),
    NOTICE_END,
    '',
  ].join('\n');
}

const OWN_NOTICE_HEADER = [
  'Frapto',
  'Copyright the Frapto contributors',
  'Licensed under the Apache License, Version 2.0 (see LICENSE).',
  '',
  '',
].join('\n');

/** `existing` with the generated block replaced (or appended); the hand-written part is never touched. */
export function withNoticeBlock(existing, block) {
  const start = existing.indexOf(NOTICE_BEGIN);
  const end = existing.indexOf(NOTICE_END);
  if (start >= 0 && end > start) {
    return (
      existing.slice(0, start) + block + existing.slice(end + NOTICE_END.length).replace(/^\n/, '')
    );
  }
  const base = existing.endsWith('\n') || existing === '' ? existing : existing + '\n';
  return base + '\n' + block;
}

// --- the whole job --------------------------------------------------------------------------------------------------

function readOr(path, fallback) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return fallback;
  }
}

/**
 * Computes the three files and, when `write` is true and there is no problem, writes them. With `write: false` it
 * compares them with what is on disk and reports every file that differs.
 */
export function generate({ root, appDir, write }) {
  const bundlePath = join(appDir, 'dist', 'frapto.mjs');
  const bundleText = readOr(bundlePath, undefined);
  const rel = (p) => relative(root, p).split('\\').join('/');
  if (bundleText === undefined) {
    return {
      ok: false,
      problems: [`cannot read ${rel(bundlePath)}: build the bundle first (pnpm build:cli)`],
      files: {},
    };
  }
  const lockText = readOr(join(root, 'pnpm-lock.yaml'), undefined);
  if (lockText === undefined)
    return { ok: false, problems: ['cannot read pnpm-lock.yaml'], files: {} };
  const { packages, problems } = collectPackages({ bundleText, appDir, lockText });
  if (problems.length > 0) return { ok: false, problems, files: {} };

  const block = renderNoticeBlock(packages);
  const files = {
    [rel(join(appDir, 'THIRD_PARTY_LICENSES.txt'))]: renderThirdParty(packages),
    [rel(join(appDir, 'NOTICE'))]: OWN_NOTICE_HEADER + block,
    [rel(join(root, 'NOTICE'))]: withNoticeBlock(readOr(join(root, 'NOTICE'), ''), block),
  };
  const stale = Object.entries(files)
    .filter(([f, text]) => readOr(join(root, f), undefined) !== text)
    .map(([f]) => f);
  if (write) {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(root, f), text);
    return { ok: true, problems: [], files, stale };
  }
  return {
    ok: stale.length === 0,
    problems: stale.map(
      (f) => `${f} is out of date (run \`pnpm licenses:cli\` after \`pnpm build:cli\`)`,
    ),
    files,
    stale,
  };
}

function main(argv) {
  let root = join(dirname(fileURLToPath(import.meta.url)), '..');
  let appDir;
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') check = true;
    else if (a === '--root') root = resolve(argv[++i] ?? '');
    else if (a === '--app') appDir = resolve(argv[++i] ?? '');
    else {
      console.error(`collect-cli-licenses: unknown argument ${JSON.stringify(a)}`);
      return 2;
    }
  }
  appDir ??= join(root, 'apps', 'cli');
  const r = generate({ root, appDir, write: !check });
  for (const p of r.problems) console.error(`collect-cli-licenses: ${p}`);
  if (!r.ok) return 1;
  console.log(
    check
      ? 'collect-cli-licenses: up to date'
      : `collect-cli-licenses: wrote ${Object.keys(r.files).join(', ')}`,
  );
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
