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
// opening a FIFO for reading blocks until someone writes to it: O_NONBLOCK makes the open return at once (and
// changes nothing for a regular file), and the type is then checked on the open descriptor
const NONBLOCK = constants.O_NONBLOCK ?? 0;

/** The bytes of a regular file read without following a link at the end, or why not. */
async function readRegular(
  path: string,
  max: number,
  needPrivate: boolean,
  /** with `loose`, a file others can write is read and reported (`loose`) instead of refused */
  mode: 'refuse' | 'report' = 'refuse',
): Promise<
  { ok: true; data: Buffer; loose?: string } | { ok: false; missing: boolean; why: string }
> {
  try {
    const before = await lstat(path);
    if (before.isSymbolicLink()) return { ok: false, missing: false, why: 'is a symbolic link' };
    if (!before.isFile()) return { ok: false, missing: false, why: 'is not a regular file' };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      return { ok: false, missing: true, why: 'is missing' };
    return { ok: false, missing: false, why: 'cannot be inspected' };
  }
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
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
    let loose: string | undefined;
    if (needPrivate && process.platform !== 'win32') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      if ((st.mode & 0o022) !== 0) loose = 'is writable by others';
      else if (uid !== undefined && st.uid !== uid) loose = 'belongs to another user';
      if (loose !== undefined && mode === 'refuse')
        return { ok: false, missing: false, why: loose };
    }
    const buf = Buffer.alloc(Math.min(st.size, max) + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > max) return { ok: false, missing: false, why: 'is too large' };
    return {
      ok: true,
      data: buf.subarray(0, bytesRead),
      ...(loose !== undefined ? { loose } : {}),
    };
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
  /** the file is writable by others or owned by another user (only checked for the user's own file) */
  loose?: string;
}

async function readRulesFile(
  path: string,
  source: Rule['source'],
  label: string,
  private_ = false,
): Promise<LoadedFile> {
  const r = await readRegular(path, MAX_RULES_FILE_BYTES, private_, 'report');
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
  return {
    rules: parsed.rules,
    problems: parsed.problems.map((p) => `${label}: ${p}`),
    sha256,
    ...(r.loose !== undefined ? { loose: r.loose } : {}),
  };
}

/**
 * The user's own permissions file. Any problem in it means none of its allow rules apply (its deny rules, as far
 * as they were valid, still do): the caller shows `problems`.
 */
export async function loadUserRules(o: {
  file: string;
}): Promise<{ rules: RuleSet; problems: string[] }> {
  const f = await readRulesFile(o.file, 'user', 'the user permissions file', true);
  // a file that others could have written is not the user's word: its allow rules are dropped (its deny rules,
  // which can only make things stricter, are kept)
  if (f.loose !== undefined) {
    f.problems.push(`the user permissions file ${f.loose}; its allow rules are ignored`);
  }
  if (f.problems.length > 0) f.rules.allow = [];
  return { rules: f.rules, problems: f.problems };
}

const MAX_SUMMARY_CHARS = 8000;
const MAX_SHOWN_PATTERN = 1024;
const collapseBlanks = (t: string): string => t.replace(/[ \t]+/g, ' ').trim();

/**
 * What the person is asked to trust: every rule, every pattern in full (blanks collapsed so padding cannot
 * push text out of view), escaped, built from the parsed rules only; patterns that start with a star (they
 * match any program) are marked. Returns undefined when it cannot be shown in full: then the person is not
 * asked and the allow rules stay off (a summary that hides something is worse than none).
 */
function summarise(root: string, sha256: string, allow: Rule[]): string | undefined {
  const show = (s: string): string => escapeForDisplay(s).text;
  const lines = [
    `Project: ${show(root.length > 300 ? `${root.slice(0, 300)}...` : root)}`,
    `File: .frapto/permissions.toml (sha256 ${sha256.slice(0, 16)}...)`,
    `Allow rules that would apply without asking (${allow.length}):`,
  ];
  for (const r of allow) {
    const parts: string[] = [];
    let broad = '';
    for (const m of r.match) {
      const t = collapseBlanks(m);
      if (t.length > MAX_SHOWN_PATTERN) return undefined;
      if (/^\*+$/.test(t)) broad = '  [matches everything]';
      else if (t.startsWith('*') && broad === '') broad = '  [matches any program]';
      parts.push(show(t));
    }
    lines.push(`  ${show(r.tool)}: ${parts.join(', ')}${broad}`);
  }
  const text = lines.join('\n');
  return text.length > MAX_SUMMARY_CHARS ? undefined : text;
}

/**
 * The project's `.frapto/permissions.toml`, with trust applied: deny rules always; allow rules only when this
 * exact file (by hash) was trusted for this project, or `ask` says yes now (and the answer is recorded).
 * `trusted` says whether the allow rules of the returned set are in effect.
 */
export async function loadProjectRules(o: {
  root: string;
  store: TrustStore;
  /**
   * `offer` says what a "yes" would be recorded as: the pair (`key`: the project's real path, `sha256`: the file's
   * digest). A caller that cannot ask in place may keep it and record the pair later with `TrustStore.trust`.
   */
  ask?: (rulesSummary: string, offer: { key: string; sha256: string }) => Promise<boolean>;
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
    const summary = summarise(real, f.sha256, f.rules.allow);
    if (summary === undefined) {
      problems.push(
        'the project permission file is too large to show in full; its allow rules are ignored',
      );
    } else {
      try {
        answer = await o.ask(summary, { key: real, sha256: f.sha256 });
      } catch {
        answer = false;
      }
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
