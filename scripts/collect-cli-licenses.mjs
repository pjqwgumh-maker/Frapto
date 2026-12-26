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
// Policy: only the SPDX ids in ALLOWED_LICENSES. An OR expression takes the allowed side that comes first in
// ALLOWED_LICENSES (an AND side ranks as its last member), whatever the order in the expression, so the same package
// is always used under the same licence; AND needs every side allowed; WITH (exceptions), unknown ids,
// "SEE LICENSE IN", UNLICENSED and a missing field fail.
// The licence text is checked too: a package.json that says MIT next to a TODO file, a GPL text or another licence's
// text fails (see checkLicenseTexts), so the generated document cannot carry a text that is not the declared licence.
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

/**
 * Packages that ship no licence file. Keyed by the exact `name@version`: a new version is not covered and fails until
 * someone has looked at it again. The override must name the licence the package.json declares.
 */
export const LICENSE_OVERRIDES = {
  'yoga-layout@3.2.1': {
    license: 'MIT',
    // `text` is the LICENSE file of the tag v3.2.1 in the upstream repository, byte for byte. Its holder line reads
    // "Facebook, Inc. and its affiliates." The source files of the package say "Meta Platforms, Inc. and affiliates."
    // in their headers; that wording is NOT used here, because this is a copy of the licence file, not a paraphrase.
    source:
      'https://github.com/facebook/yoga/blob/v3.2.1/LICENSE (the npm package ships no licence file; its package.json declares MIT, author "Meta Open Source", and its source headers say "Meta Platforms, Inc. and affiliates")',
    text: `MIT License

Copyright (c) Facebook, Inc. and its affiliates.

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
`,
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
      ? { ok: true, chosen: id, rank: allowed.indexOf(id) }
      : { ok: false, reason: `"${t}" is not an allowed license` };
  }
  function and() {
    let v = atom();
    while (/^and$/i.test(tokens[pos] ?? '')) {
      pos++;
      const r = atom();
      v =
        v.ok && r.ok
          ? { ok: true, chosen: `${v.chosen} AND ${r.chosen}`, rank: Math.max(v.rank, r.rank) }
          : { ok: false, reason: v.ok ? r.reason : v.reason };
    }
    return v;
  }
  function or() {
    let v = and();
    while (/^or$/i.test(tokens[pos] ?? '')) {
      pos++;
      const r = and();
      if (v.ok && r.ok) {
        // both permitted: the one that comes first in ALLOWED_LICENSES, not the first one written
        if (r.rank < v.rank) v = r;
      } else if (r.ok) v = r;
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

// --- licence texts ------------------------------------------------------------------------------------------------

/** Lower case, straight quotes, one space: the way two copies of the same licence compare equal. */
function normalizeText(text) {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const MIN_LICENSE_TEXT = 300;
const PLACEHOLDER =
  /\b(?:todo|tbd|fixme|placeholder|lorem ipsum)\b|<(?:year|copyright holders?|name of author)>/i;
/** Licence families this project does not accept, whatever the package.json says (a text that names one is refused). */
const FORBIDDEN_TEXT = [
  [/gnu (?:lesser |library |affero )?general public license/, 'GNU GPL family'],
  [/mozilla public license/, 'Mozilla Public License'],
  [/server side public license/, 'Server Side Public License'],
  [/eclipse public license/, 'Eclipse Public License'],
  [/european union public licen/, 'European Union Public Licence'],
  [/common development and distribution license/, 'CDDL'],
  [/creative commons (?:attribution|zero|legal code)|cc-by|cc0/, 'Creative Commons'],
];
const BSD_OPENING =
  /redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met/;
/** What a text of each allowed licence contains (all of them, in the normalised text). */
const FINGERPRINTS = {
  MIT: [
    /permission is hereby granted, free of charge, to any person obtaining a copy/,
    /to deal in the software without restriction/,
    /the above copyright notice and this permission notice shall be included in all copies or substantial portions of the software/,
    /the software is provided "as is", without warranty of any kind/,
  ],
  ISC: [
    /permission to use, copy, modify, and\/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies/,
    /the software is provided "as is"/,
  ],
  '0BSD': [
    /permission to use, copy, modify, and\/or distribute this software for any purpose with or without fee is hereby granted\./,
    /the software is provided "as is"/,
  ],
  'BSD-2-Clause': [
    BSD_OPENING,
    /redistributions of source code must retain the above copyright notice/,
    /redistributions in binary form must reproduce the above copyright notice/,
    /this software is provided by .{1,80} "as is"/,
  ],
  'BSD-3-Clause': [
    BSD_OPENING,
    /redistributions of source code must retain the above copyright notice/,
    /redistributions in binary form must reproduce the above copyright notice/,
    /neither the name of .{1,200} (?:may be used to endorse or promote products|nor the names)/,
    /this software is provided by .{1,80} "as is"/,
  ],
  'Apache-2.0': [
    /apache license,? version 2\.0/,
    /terms and conditions for use, reproduction, and distribution/,
    /without warranties or conditions of any kind/,
  ],
  'BlueOak-1.0.0': [
    /blue oak model license/,
    /version 1\.0\.0/,
    /this license gives everyone as much permission/,
  ],
};
const NOT_IN = { '0BSD': /provided that the above copyright notice/ };

/**
 * Problems with the licence texts of one package (an empty list when they are fine): every file is long enough, holds
 * no placeholder and names no licence this project does not accept, and for each licence the package is used under
 * (`chosen`, "MIT AND ISC" is both) some file has that licence's text.
 */
export function checkLicenseTexts(chosen, texts) {
  const problems = [];
  const norm = [];
  for (const t of texts) {
    const n = normalizeText(t.text);
    norm.push({ file: t.file, n });
    const ph = PLACEHOLDER.exec(t.text);
    if (ph)
      problems.push(`${t.file} is placeholder text (${JSON.stringify(ph[0])}), not a licence`);
    for (const [re, label] of FORBIDDEN_TEXT) {
      if (re.test(n))
        problems.push(`${t.file} is ${label} licence text (copyleft or not accepted here)`);
    }
  }
  if (problems.length > 0) return problems;
  for (const id of chosen.split(/\s+AND\s+/)) {
    const prints = FINGERPRINTS[id];
    if (!prints) {
      problems.push(`no text check is defined for ${id}`);
      continue;
    }
    const hit = norm.some(
      ({ n }) => prints.every((re) => re.test(n)) && !(NOT_IN[id] ?? /$^/).test(n),
    );
    if (!hit) {
      const short = norm.every(({ n }) => n.length < MIN_LICENSE_TEXT);
      problems.push(
        short
          ? `the licence text is too short (under ${MIN_LICENSE_TEXT} characters) and does not look like ${id}`
          : `the licence text does not look like ${id} (files: ${norm.map((x) => x.file).join(', ')})`,
      );
    }
  }
  return problems;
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
    const bad = checkLicenseTexts(choice.chosen, texts);
    if (bad.length > 0) {
      for (const b of bad) problems.push(`${id}: ${b}`);
      continue;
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
