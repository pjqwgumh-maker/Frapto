// SPDX-License-Identifier: Apache-2.0
//
// What `write_file` and `edit_file` share: reading the file that is there, the plan of a change (what will be
// written, the preview, the fingerprint) and the one way a plan is carried out.
//
// THE CONTRACT BETWEEN PREVIEW AND WRITE
//   `describe` builds a plan from the file system as it is NOW and returns its fingerprint with the preview. The
//   loop shows the preview to a person (or the policy decides from it) and hands the fingerprint back to `run`.
//   `run` builds the plan again from scratch and refuses unless the fingerprint is the same: the fingerprint is
//   a hash of (the tool, the real path, the bytes the file has now, the bytes it will have), so a file that
//   changed since the preview, a path that now leads somewhere else (a symlink swapped in) and a different edit
//   all fail with "the file changed after the preview" and nothing is written. A `run` without a fingerprint
//   refuses too (it fails closed: the loop always passes one). The plan is built a third time after the
//   checkpoint hook returned (the journal behind /undo copies the file there, and a change made during the copy
//   must not be overwritten unseen) and compared again.
//   Then the write itself re-checks the target at the last moment (atomicWrite with `expect`): the file must still
//   be the very file the last plan read (device, inode, size, mtime and ctime in nanoseconds), and a file that did
//   not exist is created with link(2), which fails instead of replacing a file somebody created since.
//   What remains is the gap between that last look and the rename: two system calls, microseconds when the machine
//   is idle, but a process can be descheduled right there for milliseconds. A writer that saves in that gap loses
//   its data to the rename. There is no lock to take (editors, git and the shell do not use one). This is stated,
//   not hidden.
//
// PATHS THAT ALWAYS NEED A CONFIRMATION (outside the workspace, .env, .git, hooks, CI files, shell start-up files,
// files with credential-looking names): `describe` must not tell the model anything about what such a file holds,
// because the model sees a `describe` failure ("old_string not found", "matches 3 places", "the file is binary")
// without any person having been asked: that is a read of the file with no approval, one bit per call. So for
// these paths every failure that depends on the file (or on whether it exists) turns into a BLIND preview: the
// change as the arguments describe it, no file content, `previewIncomplete`, and a fingerprint made of the
// arguments only. The person is asked as for any change of such a path; if they agree, `run` says what is wrong.
// A blind approval never writes: the plan failed when it was made, and a plan that works by then differs from
// what was approved (a file that changed in between).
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
import { basename, dirname, sep } from 'node:path';
import { MAX_WRITE_BYTES } from '../limits.js';
import {
  ToolArgError,
  type ActionSummary,
  type PathFlag,
  type ToolContext,
  type ToolOutput,
} from '../types.js';
import { countUnsafeChars, displayPath, type OkVerdict, plural } from './common.js';
import { type DiffPreview, makeDiff } from './diff.js';
import {
  type FileIdentity,
  FsError,
  NotRegularFileError,
  PathChangedError,
  atomicWrite,
  describeFsError,
  identityOf,
  openRegularRead,
  sha256,
  sweepStaleTemps,
} from './fsutil.js';
import { isSensitiveName } from './walk.js';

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

/** write_file over an existing file: the refusal, with what to do instead. */
export function markerError(label: string): string {
  return (
    `the new content contains "${label}", a placeholder the tools and the display layer show in place of content ` +
    'they hid (a secret, a long line); replacing the file with it would put the placeholder where the real ' +
    'content was. Do not rewrite the file from what was displayed: change only the lines you mean to change with ' +
    'edit_file (it matches the real text and keeps everything else), or, if the file really must contain this ' +
    'literal text, write it with edit_file as well.'
  );
}

/** edit_file: the text is written literally (the match was made on the real text), but the person is told. */
export function markerNote(label: string): string {
  return (
    `the new text contains "${label}", the placeholder the display layer shows in place of hidden content; ` +
    'it is written literally, as given'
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
  outside_workspace:
    'outside_workspace: this path is outside the workspace, so /undo will NOT restore it by itself (a copy is kept)',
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
  | {
      kind: 'file';
      bytes: Buffer;
      mode: number;
      nlink: number;
      special: boolean;
      identity: FileIdentity;
    }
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
    const identity = identityOf(await handle.stat({ bigint: true }));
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
      identity,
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
  /** The diff (or the notes) do not show everything the write does. */
  incomplete: boolean;
  /** The name that was asked for and the real path: both go to the permission gate (flags follow either). */
  paths: string[];
  missingDirs: string[];
  /** Done in `run` for a no-op: the file already is what it should be. */
  noop: boolean;
  /** The sentence `run` returns on success (given the directories this call created). */
  done(created: string[]): string;
}

/**
 * `afterPreview`: the failure is about the CONTENT the plan depends on (no match, the file is gone ...). When a
 * preview exists, `run` says the file changed since then instead of the bare cause.
 * `verdict`: the path resolved; set on every failure that comes after it (what `describe` needs to decide whether
 * the failure may be shown before approval).
 */
export type PlanResult =
  | { ok: true; plan: Plan }
  | { ok: false; error: string; afterPreview?: boolean; verdict?: OkVerdict };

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

/** The path as the summaries show it: long paths keep their beginning and their end. */
export function shortPath(p: string): string {
  return p.length <= 240 ? p : `${p.slice(0, 100)}…${p.slice(-130)}`;
}

/** True for a path that always needs a confirmation: nothing about its content may be told before approval. */
export function needsConfirmation(v: OkVerdict): boolean {
  return (
    !v.inside ||
    v.flags.length > 0 ||
    isSensitiveName(basename(v.real)) ||
    isSensitiveName(basename(v.abs))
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
    preview: DiffPreview;
    headline: (shown: string) => string;
    /** Warnings that matter for the decision (after the flags of the path, before the other notes). */
    warnings?: string[];
    notes: string[];
    done: (shown: string, created: string[], after: Buffer) => string;
  },
): Promise<PlanResult> {
  const real = verdict.real;
  const shown = shortPath(displayPath(ctx.workspace.root, real));
  let missingDirs: string[] = [];
  if (existing.kind === 'absent') {
    const m = await missingParents(real);
    if ('error' in m) return { ok: false, error: m.error, verdict };
    missingDirs = m.dirs;
    if (missingDirs.length > 0 && !verdict.inside) {
      return {
        ok: false,
        verdict,
        error:
          'the directory does not exist and is outside the workspace; directories are only created inside the ' +
          'workspace. Create it first with an approved command, or write inside the workspace',
      };
    }
  }
  const warnings = [...(parts.warnings ?? [])];
  const incomplete = !parts.preview.complete;
  if (parts.preview.hiddenChanged > 0) {
    warnings.unshift(
      `preview incomplete: ${plural(parts.preview.hiddenChanged, 'changed line')} in ${plural(parts.preview.hiddenHunks, 'hunk')} are not shown in the diff`,
    );
  }
  if (parts.preview.cutLines > 0) {
    warnings.push(
      `preview incomplete: ${plural(parts.preview.cutLines, 'changed line')} are longer than 200 characters; only the first 200 characters of each are shown`,
    );
  }
  const notes = [...flagNotes(verdict.flags), ...warnings];
  if (verdict.abs !== real) {
    notes.push(
      `the path given (${shortPath(displayPath(ctx.workspace.root, verdict.abs))}) leads here through a symbolic link`,
    );
  }
  notes.push(...parts.notes);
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
  return {
    ok: true,
    plan: {
      real,
      shown,
      existing,
      after: parts.after,
      diff: parts.preview.text,
      headline: parts.headline(shown),
      notes,
      fingerprint: fingerprintOf(
        tool,
        real,
        existing.kind === 'file' ? existing.bytes : undefined,
        parts.after,
      ),
      incomplete,
      paths: pathsOf(verdict),
      missingDirs,
      noop: existing.kind === 'file' && existing.bytes.equals(parts.after),
      done: (created) => parts.done(shown, created, parts.after),
    },
  };
}

/** The name that was asked for and the real path (once if they are the same): flags follow either. */
function pathsOf(v: OkVerdict): string[] {
  return v.abs === v.real ? [v.real] : [v.abs, v.real];
}

export function hiddenCharsNote(n: number): string | undefined {
  return n > 0
    ? `warning: ${plural(n, 'hidden or control character')} will be written (shown escaped in the diff where it is visible; text the diff cuts off is not shown)`
    : undefined;
}

export { countUnsafeChars };

/** The loop caps the summary at 2,000 characters; the notes are in order of importance and the last ones go first. */
const SUMMARY_BUDGET = 1_900;

function joinSummary(headline: string, notes: readonly string[]): string {
  const lines = [headline.slice(0, 400)];
  let used = lines[0]?.length ?? 0;
  for (let i = 0; i < notes.length; i++) {
    const line = `Note: ${(notes[i] as string).slice(0, MAX_NOTE_CHARS)}`;
    const left = notes.length - i - 1;
    // keep room for the "more notes" line when this is not the last one
    if (used + 1 + line.length > SUMMARY_BUDGET - (left > 0 ? 40 : 0)) {
      lines.push(`Note: ${plural(notes.length - i, 'more note')} not shown`);
      break;
    }
    lines.push(line);
    used += 1 + line.length;
  }
  return lines.join('\n');
}

/** The `describe` result of a plan. */
export function summaryOf(plan: Plan): ActionSummary {
  return {
    summary: joinSummary(plan.headline, plan.notes),
    paths: plan.paths,
    ...(plan.diff !== '' ? { diff: plan.diff } : {}),
    fingerprint: plan.fingerprint,
    ...(plan.incomplete ? { previewIncomplete: true } : {}),
  };
}

/**
 * What a tool says about its arguments for a path that always needs a confirmation, when the plan failed: the
 * change as the arguments describe it, nothing about the file.
 */
export interface Blind {
  tool: string;
  /** A digest of the arguments: the blind fingerprint is made from it, the tool and the real path. */
  key: string;
  headline: (shown: string) => string;
  /** The diff of the arguments alone (old_string to new_string, or the new content). */
  diff: (shown: string) => string;
  notes: string[];
}

function blindFingerprint(b: Blind, real: string): string {
  return sha256(`frapto-blind-v1\0${b.tool}\0${real}\0${b.key}`);
}

function blindSummary(b: Blind, v: OkVerdict, ctx: ToolContext): ActionSummary {
  const shown = shortPath(displayPath(ctx.workspace.root, v.real));
  const notes = [
    ...flagNotes(v.flags),
    'preview incomplete: the file was not checked before approval (this location always needs a confirmation and what it holds is not read until you agree); the diff below is the change as requested, and nothing is written unless the file turns out to be as it expects',
    ...(v.abs !== v.real
      ? [
          `the path given (${shortPath(displayPath(ctx.workspace.root, v.abs))}) leads here through a symbolic link`,
        ]
      : []),
    ...b.notes,
  ];
  const diff = b.diff(shown);
  return {
    summary: joinSummary(b.headline(shown), notes),
    paths: pathsOf(v),
    ...(diff !== '' ? { diff } : {}),
    fingerprint: blindFingerprint(b, v.real),
    previewIncomplete: true,
  };
}

/** The diff of the arguments alone, for a blind preview. */
export function blindDiff(before: string, after: string, path: string): string {
  return makeDiff(before, after, path);
}

/**
 * `describe`: the preview, or a ToolArgError (the loop reports it to the model without asking anyone) - except for
 * a path that always needs a confirmation, where a plan that fails gives a blind preview instead (see the top).
 */
export async function describePlan(
  planner: Planner,
  ctx: ToolContext,
  blind: () => Blind,
): Promise<ActionSummary> {
  const r = await planner(ctx);
  if (r.ok) return summaryOf(r.plan);
  if (r.verdict !== undefined && needsConfirmation(r.verdict)) {
    return blindSummary(blind(), r.verdict, ctx);
  }
  throw new ToolArgError(r.error);
}

const STALE =
  'The file changed after the preview was made (or the path now leads somewhere else), so nothing was written. ' +
  'Call read_file again and repeat the change.';

const NO_PREVIEW =
  'No preview was made for this call, so nothing was written (write tools only run after their preview was ' +
  'shown and approved).';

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

/** Directories whose old temp files were looked for in this process (once each: a write is not a directory scan). */
const swept = new Set<string>();
function sweepOnce(dir: string): Promise<number> {
  if (swept.has(dir)) return Promise.resolve(0);
  if (swept.size > 500) swept.clear();
  swept.add(dir);
  return sweepStaleTemps(dir);
}

/** `run`: carry out the plan the preview was made from, or refuse. */
export async function runPlan(
  planner: Planner,
  ctx: ToolContext,
  blind: () => Blind,
): Promise<ToolOutput> {
  const aborted = fail('The write was aborted before anything was written.');
  if (ctx.signal.aborted) return aborted;

  const first = await planner(ctx);
  if (ctx.signal.aborted) return aborted;
  if (!first.ok) {
    const v = first.verdict;
    if (v !== undefined && needsConfirmation(v)) {
      // what the file is like is told only after a person agreed to the access (the fingerprint says they did)
      if (ctx.fingerprint === undefined) return fail(NO_PREVIEW);
      return fail(
        ctx.fingerprint === blindFingerprint(blind(), v.real)
          ? first.error
          : `${STALE} (Now: ${first.error})`,
      );
    }
    return fail(
      first.afterPreview === true && ctx.fingerprint !== undefined
        ? `${STALE} (Now: ${first.error})`
        : first.error,
    );
  }
  const plan = first.plan;
  if (ctx.fingerprint === undefined) return fail(NO_PREVIEW);
  if (plan.fingerprint !== ctx.fingerprint) return fail(STALE);
  if (plan.noop)
    return { content: `${plan.shown}: unchanged, the file already has exactly this content.` };
  if (ctx.signal.aborted) return aborted;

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
  // deepest first: a directory can only be removed once the one below it is gone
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
    await sweepOnce(dirname(plan.real));
    await atomicWrite(plan.real, plan.after, undefined, {
      expect: again.plan.existing.kind === 'file' ? again.plan.existing.identity : 'absent',
    });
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
  const done = plan.done(created);
  return {
    content: isOutside(ctx, plan.real)
      ? `${done} This file is outside the workspace: /undo will not restore it by itself (a copy of the earlier content is kept).`
      : done,
  };
}

/** Is `real` outside the workspace root? (Those writes are journaled, but never undone without an explicit yes.) */
function isOutside(ctx: ToolContext, real: string): boolean {
  const root = ctx.workspace.root;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return real !== root && !real.startsWith(prefix);
}
