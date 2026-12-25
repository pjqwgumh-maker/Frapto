// SPDX-License-Identifier: Apache-2.0
//
// What `write_file` and `edit_file` share: reading the file that is there, the plan of a change (what will be
// written, the preview, the fingerprint) and the one way a plan is carried out.
//
// THE CONTRACT BETWEEN PREVIEW AND WRITE
//   `describe` builds a plan from the file system as it is NOW and returns its fingerprint with the preview. The
//   loop shows the preview to a person (or the policy decides from it) and hands the fingerprint back to `run`.
//   `run` builds the plan again from scratch and refuses unless the fingerprint is the same: the fingerprint is
//   a hash of (the real path, the bytes the file has now, the bytes it will have), so a file that changed since
//   the preview, a path that now leads somewhere else (a symlink swapped in) and a different edit all fail with
//   "the file changed after the preview" and nothing is written. A `run` without a fingerprint refuses too (it
//   fails closed: the loop always passes one). The plan is built a third time after the checkpoint hook returned
//   (the journal behind /undo copies the file there, and a change made during the copy must not be overwritten
//   unseen) and compared again.
//   What remains: a change made between that last comparison and the rename (microseconds). The rename replaces
//   the file, so a writer that still holds the old inode loses its data; there is no file lock to take (editors,
//   git and the shell do not use one). This is stated, not hidden.
//
// ORDER OF A WRITE
//   plan -> compare -> beforeWrite(real) -> plan again, compare -> create missing parent directories (each is
//   reported with noteDirCreated) -> atomicWrite (temp file in the same directory, fsync, rename) -> afterWrite.
//   The abort signal is checked between all of these; a failure after the directories were created removes the
//   ones this call created (empty, deepest first). A failure of afterWrite is reported as an error that says the
//   file WAS written (the journal may then not be able to undo it).
//
// Missing parent directories are created only inside the workspace, one level at a time under the real path (so
// never through a symlink: `resolve` has already replaced every link by its target and refused those that lead
// out of the workspace).

import { mkdir, lstat, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { MAX_WRITE_BYTES } from '../limits.js';
import {
  ToolArgError,
  type ActionSummary,
  type PathFlag,
  type ToolContext,
  type ToolOutput,
} from '../types.js';
import { countUnsafeChars, displayPath, type OkVerdict, plural } from './common.js';
import {
  FsError,
  NotRegularFileError,
  PathChangedError,
  atomicWrite,
  describeFsError,
  openRegularRead,
  sha256,
} from './fsutil.js';

/** Characters of a text in a preview's summary line for a path etc. stay small; see ActionSummary caps in loop.ts. */
const MAX_NOTE_CHARS = 300;

// ------------------------------------------------------------------------------------------ text helpers

export const MIB_TEXT = `${MAX_WRITE_BYTES / (1024 * 1024)} MiB`;

/** Text that the display layer (the tools' own result format and the loop) puts in the place of real content. */
const DISPLAY_MARKERS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: '[redacted]', re: /\[redacted\]/g },
  {
    label: '… [line truncated: N bytes in the line]',
    re: /… \[line truncated: \d+ bytes in the line\]/g,
  },
  { label: '[N characters before]…', re: /\[\d+ characters before\]…/g },
  { label: '… [N more characters]', re: /… \[\d+ more characters\]/g },
  { label: '… [N characters omitted] …', re: /… \[\d+ characters omitted\] …/g },
];

function countMatches(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length;
}

/** The first placeholder of the display layer found in `s`, or undefined. */
export function findDisplayMarker(s: string): string | undefined {
  return DISPLAY_MARKERS.find((m) => countMatches(s, m.re) > 0)?.label;
}

/**
 * A placeholder that `after` holds more often than `before`: the text was reconstructed from something the display
 * layer had rewritten (`[redacted]` stands for a real secret), and writing it would destroy the real value.
 * Undefined when there is none. A file that really contains such text keeps it (the count does not grow).
 */
export function introducedMarker(before: string, after: string): string | undefined {
  return DISPLAY_MARKERS.find((m) => countMatches(after, m.re) > countMatches(before, m.re))?.label;
}

export function markerError(label: string): string {
  return (
    `the new text contains "${label}", a placeholder the tools and the display layer show in place of content ` +
    'they hid (a secret, a long line); writing it would replace the real content with the placeholder. ' +
    'Keep the original text of that part (do not rewrite it from what was displayed), or edit only the lines ' +
    'around it.'
  );
}

export type EolKind = 'none' | 'lf' | 'crlf' | 'cr' | 'mixed';

export interface EolStats {
  kind: EolKind;
  crlf: number;
  lf: number;
  cr: number;
}

/** The line ending style of a text: `crlf` means every line end is CRLF and there is no lone CR or LF. */
export function eolStats(text: string): EolStats {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  let i = text.indexOf('\r');
  let j = text.indexOf('\n');
  // count by the characters, not with regexes: two linear scans
  while (j !== -1) {
    if (j > 0 && text.charCodeAt(j - 1) === 13) crlf++;
    else lf++;
    j = text.indexOf('\n', j + 1);
  }
  while (i !== -1) {
    if (text.charCodeAt(i + 1) !== 10) cr++;
    i = text.indexOf('\r', i + 1);
  }
  let kind: EolKind;
  if (crlf + lf + cr === 0) kind = 'none';
  else if (crlf > 0 && lf === 0 && cr === 0) kind = 'crlf';
  else if (crlf === 0 && cr === 0) kind = 'lf';
  else if (crlf === 0 && lf === 0) kind = 'cr';
  else kind = 'mixed';
  return { kind, crlf, lf, cr };
}

export const EOL_NAMES: Record<EolKind, string> = {
  none: 'no line ends',
  lf: 'LF',
  crlf: 'CRLF',
  cr: 'CR',
  mixed: 'mixed',
};

export function lineCount(text: string): number {
  if (text === '') return 0;
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  return text.endsWith('\n') ? n : n + 1;
}

/** `bytes` as text. `valid` is false when it was not UTF-8 (the bad bytes became U+FFFD). BOM is not removed. */
export function decodeBytes(bytes: Buffer): { text: string; valid: boolean } {
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      valid: true,
    };
  } catch {
    return {
      text: new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes),
      valid: false,
    };
  }
}

export function stripBom(text: string): { body: string; bom: boolean } {
  return text.charCodeAt(0) === 0xfeff
    ? { body: text.slice(1), bom: true }
    : { body: text, bom: false };
}

// ------------------------------------------------------------------------------------------ the path

/**
 * The verdict of the workspace for a path a tool is about to WRITE, or the one error text to give. A path that
 * leads out of the workspace through a symbolic link is refused (what the person approved was a path inside the
 * project). An absolute path outside the workspace passes: the permission engine always asks for it.
 */
export async function resolveForWrite(
  ctx: ToolContext,
  input: string,
): Promise<{ ok: true; verdict: OkVerdict } | { ok: false; error: string }> {
  let v;
  try {
    v = await ctx.workspace.resolve(input, 'write');
  } catch {
    return { ok: false, error: 'the path could not be checked' };
  }
  if (!v.ok) return { ok: false, error: v.message };
  if (v.flags.includes('symlink_escape')) {
    return {
      ok: false,
      error:
        'this path goes through a symbolic link that leads outside the workspace; it is not written. ' +
        'Use the real location as an absolute path if you mean to write there.',
    };
  }
  return { ok: true, verdict: v };
}

const FLAG_NOTES: Partial<Record<PathFlag, string>> = {
  outside_workspace: 'outside_workspace: this path is outside the workspace',
  git_internal: 'git_internal: inside a .git directory (hooks and configuration can run code)',
  dotenv: 'dotenv: an environment file that usually holds secrets',
  exec_config:
    'exec_config: a file that makes something run later without a command (hooks, CI, editor tasks, Frapto configuration)',
  shell_startup: 'shell_startup: runs at login or at the next git call',
};

export function flagNotes(flags: readonly PathFlag[]): string[] {
  return flags.flatMap((f) => (FLAG_NOTES[f] !== undefined ? [FLAG_NOTES[f] as string] : []));
}

// ------------------------------------------------------------------------------------------ the old file

export type Existing =
  | { kind: 'absent' }
  | { kind: 'file'; bytes: Buffer; mode: number; nlink: number; special: boolean }
  | { kind: 'refused'; error: string };

/**
 * What is at `real` now: nothing, a regular text-sized file with its bytes, or a reason it must not be written
 * (directory, FIFO ..., read-only, larger than the limit, binary). Never throws.
 */
export async function readExisting(real: string): Promise<Existing> {
  let opened;
  try {
    opened = await openRegularRead(real);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (code === 'ENOENT') return { kind: 'absent' };
    if (e instanceof NotRegularFileError) {
      return {
        kind: 'refused',
        error:
          e.kind === 'directory'
            ? 'the path is a directory; this tool works on files'
            : `the path is not a regular file (${e.kind}); it is not written`,
      };
    }
    if (e instanceof PathChangedError) {
      return {
        kind: 'refused',
        error: `the path changed while it was being checked (${e.message})`,
      };
    }
    return { kind: 'refused', error: `the file cannot be read: ${describeFsError(e)}` };
  }
  const { handle, stat } = opened;
  try {
    if (stat.size > MAX_WRITE_BYTES) {
      return {
        kind: 'refused',
        error:
          `the file is ${stat.size} bytes, too large to preview and replace (the limit is ${MIB_TEXT}); ` +
          'change it with a command instead',
      };
    }
    if (process.platform !== 'win32' && (stat.mode & 0o200) === 0) {
      return {
        kind: 'refused',
        error:
          `the file is read-only (mode ${(stat.mode & 0o777).toString(8).padStart(3, '0')}); it is not changed. ` +
          'If it should be written, make it writable first (chmod u+w) with an approved command',
      };
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await handle.read(buf, got, buf.length - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const extra = Buffer.allocUnsafe(1);
    if (got === buf.length && (await handle.read(extra, 0, 1, got)).bytesRead > 0) {
      return {
        kind: 'refused',
        error: `the file is growing and is now larger than ${MIB_TEXT}; it is not written`,
      };
    }
    const bytes = buf.subarray(0, got);
    if (bytes.includes(0)) {
      const utf16 =
        bytes.length >= 2 &&
        ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
      return {
        kind: 'refused',
        error:
          `the file is binary (it contains NUL bytes, ${bytes.length} bytes)` +
          (utf16 ? ' and looks like UTF-16 text: convert it to UTF-8 first' : '') +
          '; this tool only changes UTF-8 text files',
      };
    }
    return {
      kind: 'file',
      bytes,
      mode: stat.mode & 0o777,
      nlink: Number(stat.nlink),
      special: (stat.mode & 0o7000) !== 0,
    };
  } catch (e) {
    return { kind: 'refused', error: `the file cannot be read: ${describeFsError(e)}` };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The directories that do not exist yet above `real`, shallowest first; or why the path cannot be created. */
async function missingParents(real: string): Promise<{ dirs: string[] } | { error: string }> {
  const dirs: string[] = [];
  let d = dirname(real);
  for (;;) {
    try {
      const st = await lstat(d);
      if (st.isSymbolicLink())
        return { error: 'a parent directory is a symbolic link now; it is not written' };
      if (!st.isDirectory()) return { error: 'a parent of the path is not a directory' };
      return { dirs: dirs.reverse() };
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      if (code === 'ENOTDIR') return { error: 'a parent of the path is not a directory' };
      if (code !== 'ENOENT')
        return { error: `the directory cannot be checked: ${describeFsError(e)}` };
      const up = dirname(d);
      if (up === d) return { error: 'the path has no existing parent directory' };
      dirs.push(d);
      d = up;
    }
  }
}

// ------------------------------------------------------------------------------------------ the plan

export interface Plan {
  real: string;
  shown: string;
  existing: Extract<Existing, { kind: 'absent' | 'file' }>;
  after: Buffer;
  diff: string;
  /** The first line of the summary. */
  headline: string;
  notes: string[];
  fingerprint: string;
  missingDirs: string[];
  /** Done in `run` for a no-op: the file already is what it should be. */
  noop: boolean;
  /** The sentence `run` returns on success (given the directories this call created). */
  done(created: string[]): string;
}

/**
 * `afterPreview`: the failure is about the CONTENT the plan depends on (no match, the file is gone ...). When a
 * preview exists, `run` says the file changed since then instead of the bare cause.
 */
export type PlanResult =
  { ok: true; plan: Plan } | { ok: false; error: string; afterPreview?: boolean };

export type Planner = (ctx: ToolContext) => Promise<PlanResult>;

export function fingerprintOf(
  tool: string,
  real: string,
  before: Buffer | undefined,
  after: Buffer,
): string {
  return sha256(
    `frapto-write-v1\0${tool}\0${real}\0${before === undefined ? '-' : sha256(before)}\0${sha256(after)}`,
  );
}

/** Everything the plans of both tools do after the new bytes are known. */
export async function finishPlan(
  tool: string,
  ctx: ToolContext,
  verdict: OkVerdict,
  existing: Extract<Existing, { kind: 'absent' | 'file' }>,
  parts: {
    after: Buffer;
    diff: string;
    headline: string;
    notes: string[];
    done: (shown: string, created: string[], after: Buffer) => string;
  },
): Promise<PlanResult> {
  const real = verdict.real;
  const shown = displayPath(ctx.workspace.root, real);
  let missingDirs: string[] = [];
  if (existing.kind === 'absent') {
    const m = await missingParents(real);
    if ('error' in m) return { ok: false, error: m.error };
    missingDirs = m.dirs;
    if (missingDirs.length > 0 && !verdict.inside) {
      return {
        ok: false,
        error:
          'the directory does not exist and is outside the workspace; directories are only created inside the ' +
          'workspace. Create it first with an approved command, or write inside the workspace',
      };
    }
  }
  const notes = [...parts.notes];
  if (missingDirs.length > 0) {
    notes.push(
      `creates ${plural(missingDirs.length, 'directory', 'directories')}: ` +
        missingDirs.map((d) => displayPath(ctx.workspace.root, d)).join(', '),
    );
  }
  if (existing.kind === 'file' && existing.nlink > 1) {
    notes.push(
      `this file has ${existing.nlink} hard links; the write replaces this name only, the other names keep the old content`,
    );
  }
  if (existing.kind === 'file' && existing.special) {
    notes.push(
      'this file has setuid, setgid or sticky permission bits; the write does not keep them',
    );
  }
  notes.push(...flagNotes(verdict.flags));
  return {
    ok: true,
    plan: {
      real,
      shown,
      existing,
      after: parts.after,
      diff: parts.diff,
      headline: parts.headline,
      notes,
      fingerprint: fingerprintOf(
        tool,
        real,
        existing.kind === 'file' ? existing.bytes : undefined,
        parts.after,
      ),
      missingDirs,
      noop: existing.kind === 'file' && existing.bytes.equals(parts.after),
      done: (created) => parts.done(shown, created, parts.after),
    },
  };
}

export function hiddenCharsNote(n: number): string | undefined {
  return n > 0
    ? `warning: ${plural(n, 'hidden or control character')} will be written (shown escaped in the diff where it is visible; text the diff cuts off is not shown)`
    : undefined;
}

export { countUnsafeChars };

/** The `describe` result of a plan. */
export function summaryOf(plan: Plan): ActionSummary {
  const lines = [plan.headline, ...plan.notes.map((n) => `Note: ${n.slice(0, MAX_NOTE_CHARS)}`)];
  return {
    summary: lines.join('\n'),
    paths: [plan.real],
    ...(plan.diff !== '' ? { diff: plan.diff } : {}),
    fingerprint: plan.fingerprint,
  };
}

/** `describe`: the preview, or a ToolArgError (the loop reports it to the model without asking anyone). */
export async function describePlan(planner: Planner, ctx: ToolContext): Promise<ActionSummary> {
  const r = await planner(ctx);
  if (!r.ok) throw new ToolArgError(r.error);
  return summaryOf(r.plan);
}

const STALE =
  'The file changed after the preview was made (or the path now leads somewhere else), so nothing was written. ' +
  'Call read_file again and repeat the change.';

function reason(e: unknown): string {
  const m = e instanceof Error ? e.message : '';
  return m.replace(/[\r\n\t]+/g, ' ').slice(0, 200);
}

function fsMessage(e: unknown): string {
  if (e instanceof NotRegularFileError || e instanceof PathChangedError || e instanceof FsError)
    return e.message;
  return describeFsError(e);
}

function fail(content: string): ToolOutput {
  return { content, isError: true };
}

/** `run`: carry out the plan the preview was made from, or refuse. */
export async function runPlan(planner: Planner, ctx: ToolContext): Promise<ToolOutput> {
  const aborted = fail('The write was aborted before anything was written.');
  if (ctx.signal.aborted) return aborted;

  const first = await planner(ctx);
  if (!first.ok) {
    return fail(
      first.afterPreview === true && ctx.fingerprint !== undefined
        ? `${STALE} (Now: ${first.error})`
        : first.error,
    );
  }
  const plan = first.plan;
  if (ctx.fingerprint === undefined) {
    return fail(
      'No preview was made for this call, so nothing was written (write tools only run after their preview was ' +
        'shown and approved).',
    );
  }
  if (plan.fingerprint !== ctx.fingerprint) return fail(STALE);
  if (plan.noop)
    return { content: `${plan.shown}: unchanged, the file already has exactly this content.` };

  try {
    await ctx.checkpoint.beforeWrite(plan.real);
  } catch (e) {
    return fail(
      `The checkpoint refused this write, so nothing was written: ${reason(e) || 'no reason given'}`,
    );
  }
  if (ctx.signal.aborted) return aborted;

  // the checkpoint took its copy: the file must still be what the preview showed
  const again = await planner(ctx);
  if (!again.ok || again.plan.fingerprint !== ctx.fingerprint) return fail(STALE);
  if (ctx.signal.aborted) return aborted;

  const created: string[] = [];
  const rollback = async (): Promise<void> => {
    for (const d of created.reverse()) await rmdir(d).catch(() => undefined);
  };
  try {
    for (const d of plan.missingDirs) {
      try {
        await mkdir(d);
      } catch (e) {
        if ((e as { code?: unknown }).code !== 'EEXIST') throw e;
        const st = await lstat(d);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new PathChangedError('a directory was replaced while it was being created');
        }
        continue; // someone else made it a moment ago: not ours to report or remove
      }
      created.push(d);
      ctx.checkpoint.noteDirCreated(d);
    }
    if (ctx.signal.aborted) {
      await rollback();
      return aborted;
    }
    await atomicWrite(plan.real, plan.after);
  } catch (e) {
    await rollback();
    return fail(`Nothing was written: ${fsMessage(e)}`);
  }

  try {
    await ctx.checkpoint.afterWrite(plan.real);
  } catch (e) {
    return fail(
      `The file WAS written, but the checkpoint could not record it (${reason(e) || 'no reason given'}), ` +
        'so /undo may not be able to restore it.',
    );
  }
  return { content: plan.done(created) };
}
