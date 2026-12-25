// SPDX-License-Identifier: Apache-2.0
//
// Which permission files may speak. A repository can ship `.frapto/permissions.toml`; whoever wrote it is not
// necessarily the person at the keyboard, so its ALLOW rules count only after that person has said so for exactly
// this file: trust is a pair (real path of the project, SHA-256 of the file's bytes) in `<data>/trusted-projects.json`
// (0600, replaced atomically). Change one byte and the trust is gone. DENY rules of a project file always apply (a
// project may make itself stricter, never looser).
//
// Fail closed everywhere: a file that cannot be read safely (a symlink, not a regular file, too large, not UTF-8,
// not valid TOML, any entry with a problem), a trust file that is damaged or writable by others, a callback that
// throws or answers anything but `true` - each one means "no allow rules from this file".
//
// The bytes that are hashed are the bytes that are parsed (one read), so the file cannot change between the two.
// The rules are read once, at start: a later change of the file (by the agent through a shell, say) takes effect
// at the next start and is then a different hash.

import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { escapeForDisplay } from '../terminal.js';
import { MAX_RULES_FILE_BYTES, emptyRules, parseRules, type Rule, type RuleSet } from './rules.js';

export interface TrustStore {
  isTrusted(root: string, fileSha256: string): Promise<boolean>;
  trust(root: string, fileSha256: string): Promise<void>;
}

const TRUST_FILE = 'trusted-projects.json';
const MAX_TRUST_FILE_BYTES = 1024 * 1024;
const MAX_TRUSTED = 500;
const SHA256 = /^[0-9a-f]{64}$/;

interface TrustEntry {
  root: string;
  sha256: string;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** The bytes of a regular file read without following a link at the end, or why not. */
async function readRegular(
  path: string,
  max: number,
  needPrivate: boolean,
): Promise<{ ok: true; data: Buffer } | { ok: false; missing: boolean; why: string }> {
  try {
    const before = await lstat(path);
    if (before.isSymbolicLink()) return { ok: false, missing: false, why: 'is a symbolic link' };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      return { ok: false, missing: true, why: 'is missing' };
    return { ok: false, missing: false, why: 'cannot be inspected' };
  }
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, missing: true, why: 'is missing' };
    return {
      ok: false,
      missing: false,
      why: code === 'ELOOP' ? 'is a symbolic link' : 'cannot be opened',
    };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, missing: false, why: 'is not a regular file' };
    if (st.size > max) return { ok: false, missing: false, why: 'is too large' };
    if (needPrivate && process.platform !== 'win32') {
      if ((st.mode & 0o022) !== 0)
        return { ok: false, missing: false, why: 'is writable by others' };
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      if (uid !== undefined && st.uid !== uid)
        return { ok: false, missing: false, why: 'belongs to another user' };
    }
    const buf = Buffer.alloc(Math.min(st.size, max) + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > max) return { ok: false, missing: false, why: 'is too large' };
    return { ok: true, data: buf.subarray(0, bytesRead) };
  } catch {
    return { ok: false, missing: false, why: 'cannot be read' };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

function parseTrust(data: Buffer): TrustEntry[] {
  try {
    const doc = JSON.parse(data.toString('utf8')) as unknown;
    if (typeof doc !== 'object' || doc === null) return [];
    const list = (doc as { projects?: unknown }).projects;
    if (!Array.isArray(list)) return [];
    const out: TrustEntry[] = [];
    for (const e of list) {
      if (typeof e !== 'object' || e === null) continue;
      const { root, sha256 } = e as { root?: unknown; sha256?: unknown };
      if (typeof root === 'string' && typeof sha256 === 'string' && SHA256.test(sha256)) {
        out.push({ root, sha256 });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** `<data>/trusted-projects.json`. Trust belongs to ONE hash per project: trusting a new version replaces the old. */
export function openTrustStore(dataDir: string): TrustStore {
  const file = join(dataDir, TRUST_FILE);
  let queue: Promise<unknown> = Promise.resolve();

  const load = async (): Promise<TrustEntry[]> => {
    const r = await readRegular(file, MAX_TRUST_FILE_BYTES, true);
    return r.ok ? parseTrust(r.data) : [];
  };

  return {
    async isTrusted(root, fileSha256) {
      if (typeof root !== 'string' || root === '' || !SHA256.test(fileSha256)) return false;
      try {
        return (await load()).some((e) => e.root === root && e.sha256 === fileSha256);
      } catch {
        return false;
      }
    },
    trust(root, fileSha256) {
      if (typeof root !== 'string' || root === '' || !SHA256.test(fileSha256)) {
        return Promise.reject(new TypeError('cannot record trust for this project'));
      }
      const run = async (): Promise<void> => {
        const entries = (await load()).filter((e) => e.root !== root);
        entries.push({ root, sha256: fileSha256 });
        const kept = entries.slice(-MAX_TRUSTED);
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        const fh = await open(
          tmp,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
          0o600,
        );
        try {
          await fh.writeFile(
            JSON.stringify({ version: 1, projects: kept }, null, 2) + '\n',
            'utf8',
          );
          await fh.sync();
        } finally {
          await fh.close();
        }
        try {
          await rename(tmp, file);
        } catch (e) {
          await unlink(tmp).catch(() => undefined);
          throw e;
        }
      };
      // one write at a time in this process; across processes the last writer wins (a lost entry only asks again)
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

// ---------------------------------------------------------------------------------------------- rule files

const decoder = new TextDecoder('utf-8', { fatal: true });

interface LoadedFile {
  rules: RuleSet;
  problems: string[];
  sha256: string | undefined;
}

async function readRulesFile(
  path: string,
  source: Rule['source'],
  label: string,
): Promise<LoadedFile> {
  const r = await readRegular(path, MAX_RULES_FILE_BYTES, false);
  if (!r.ok) {
    return {
      rules: emptyRules(),
      problems: r.missing ? [] : [`${label} ${r.why}; it is ignored`],
      sha256: undefined,
    };
  }
  let text: string;
  try {
    text = decoder.decode(r.data);
  } catch {
    return {
      rules: emptyRules(),
      problems: [`${label} is not valid UTF-8; it is ignored`],
      sha256: undefined,
    };
  }
  const sha256 = createHash('sha256').update(r.data).digest('hex');
  const parsed = parseRules(text, source);
  return { rules: parsed.rules, problems: parsed.problems.map((p) => `${label}: ${p}`), sha256 };
}

/**
 * The user's own permissions file. Any problem in it means none of its allow rules apply (its deny rules, as far
 * as they were valid, still do): the caller shows `problems`.
 */
export async function loadUserRules(o: {
  file: string;
}): Promise<{ rules: RuleSet; problems: string[] }> {
  const f = await readRulesFile(o.file, 'user', 'the user permissions file');
  if (f.problems.length > 0) f.rules.allow = [];
  return { rules: f.rules, problems: f.problems };
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}...` : s);

/** What the person is asked to trust: escaped, capped, built from the parsed rules only. */
function summarise(root: string, sha256: string, allow: Rule[]): string {
  const show = (s: string): string => escapeForDisplay(s).text;
  const lines = [
    `Project: ${show(clip(root, 300))}`,
    `File: .frapto/permissions.toml (sha256 ${sha256.slice(0, 16)}...)`,
    `Allow rules that would apply without asking (${allow.length}):`,
  ];
  for (const r of allow.slice(0, 40)) {
    const broad = r.match.some((m) => /^[*]+$/.test(m.trim())) ? '  [matches everything]' : '';
    lines.push(`  ${show(r.tool)}: ${r.match.map((m) => show(clip(m, 200))).join(', ')}${broad}`);
  }
  if (allow.length > 40) lines.push(`  ... and ${allow.length - 40} more`);
  return lines.join('\n');
}

/**
 * The project's `.frapto/permissions.toml`, with trust applied: deny rules always; allow rules only when this
 * exact file (by hash) was trusted for this project, or `ask` says yes now (and the answer is recorded).
 * `trusted` says whether the allow rules of the returned set are in effect.
 */
export async function loadProjectRules(o: {
  root: string;
  store: TrustStore;
  ask?: (rulesSummary: string) => Promise<boolean>;
}): Promise<{
  rules: RuleSet;
  trusted: boolean;
  ignoredAllowCount: number;
  problems: string[];
}> {
  const none = (problems: string[] = []) => ({
    rules: emptyRules(),
    trusted: false,
    ignoredAllowCount: 0,
    problems,
  });
  let real: string;
  try {
    real = await realpath(o.root);
  } catch {
    return none(['the project directory cannot be read; its permission file is ignored']);
  }
  const dir = join(real, '.frapto');
  try {
    const st = await lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return none(['.frapto is not a plain directory; its permission file is ignored']);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return none();
    return none(['.frapto cannot be inspected; its permission file is ignored']);
  }
  const f = await readRulesFile(
    join(dir, 'permissions.toml'),
    'project',
    'the project permissions file',
  );
  if (f.sha256 === undefined) return none(f.problems);
  const total = f.rules.allow.length;
  if (f.problems.length > 0) {
    // a damaged file grants nothing; what deny rules were valid still apply
    return {
      rules: { allow: [], deny: f.rules.deny },
      trusted: false,
      ignoredAllowCount: total,
      problems: f.problems,
    };
  }
  if (total === 0) {
    return { rules: f.rules, trusted: false, ignoredAllowCount: 0, problems: [] };
  }
  const problems: string[] = [];
  let trusted = false;
  try {
    trusted = await o.store.isTrusted(real, f.sha256);
  } catch {
    trusted = false;
  }
  if (!trusted && o.ask !== undefined) {
    let answer: unknown = false;
    try {
      answer = await o.ask(summarise(real, f.sha256, f.rules.allow));
    } catch {
      answer = false;
    }
    if (answer === true) {
      try {
        await o.store.trust(real, f.sha256);
        trusted = true;
      } catch {
        problems.push('the trust decision could not be saved; the project allow rules are ignored');
      }
    }
  }
  if (!trusted) {
    return {
      rules: { allow: [], deny: f.rules.deny },
      trusted: false,
      ignoredAllowCount: total,
      problems,
    };
  }
  return { rules: f.rules, trusted: true, ignoredAllowCount: 0, problems };
}
