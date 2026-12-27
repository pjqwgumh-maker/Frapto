// SPDX-License-Identifier: Apache-2.0
//
// What `generate_image` and `generate_video` share: the port the composition root hands them, the session's cost
// ledger, the checks on where a file may go and what it is, and the one way a generated file is saved.
//
// THE RULES THIS FILE KEEPS
//   * The model and the relay choose nothing about the file. The directory is the person's `[media] output_dir`
//     (checked against the workspace: inside it, no symbolic link out, not `.git`, `.env*`, `.frapto/` and the
//     like, one new level at most); the name is made here (`<kind>-<UTC time>-<8 hex>.<ext>`); the extension
//     comes from the first bytes of the file (`sniffMedia`), never from a name, a content type or a URL.
//   * A file is written to a temp file created with O_EXCL | O_NOFOLLOW in that directory, looked at, and only
//     then given its name with link(2): a name that exists is never replaced (a new random part is tried). A file
//     that is not what the tool promised (an SVG, a GIF, an executable, an image where a video was asked) is
//     deleted and reported. The bytes are never given to the model.
//   * Text that comes from the relay (error texts, job errors) is data: it goes through the display path (control
//     and escape sequences removed, secrets redacted) and is cut before it is put in a result.
//   * Money: every call reserves its own limit (`max_cost_usd`, which is also what the relay is told) in the
//     session ledger BEFORE anything is sent. A call whose request may have been made (a lost answer, an abort
//     after the request left) keeps its reservation: the relay may have billed it. Nothing is sent twice.

import { randomBytes } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { RelayHttpError, RelayNetworkError, type MediaClient } from '@frapto/relay-client';
import type { Clock } from '../clock.js';
import type { Display } from '../display.js';
import { capText, escapeForDisplay } from '../terminal.js';
import { ToolArgError, type ToolContext } from '../types.js';
import { cutText, displayPath, isWellFormedText } from './common.js';

/** The longest an image may be (bytes). */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** The longest a video may be (bytes). */
export const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
/** The longest prompt a call takes (characters). */
export const MAX_PROMPT_CHARS = 4000;
/** What the approval screen may take of a summary, measured after hidden characters are shown escaped. */
export const SUMMARY_BUDGET_CHARS = 1800;
/** The longest piece of relay text that goes into a result. */
const MAX_RELAY_TEXT = 300;
/** How many names are tried before the call gives up (a name that exists is never replaced). */
const NAME_TRIES = 8;
/** How long an estimate, or a cancel, may take. */
export const DEFAULT_SIDE_CALL_MS = 5000;

// ---------------------------------------------------------------- the port and the ledger

/** The money a session may spend on media. In memory only: a resumed or restarted session starts at 0. */
export interface SessionSpend {
  /** What is counted: calls that are done and calls that are in flight. */
  spent(): number;
  reserve(
    usd: number,
  ): { ok: true; commit(): void; release(): void } | { ok: false; spent: number; cap: number };
}

export interface MediaPort {
  client: MediaClient;
  imageModel: string;
  videoRoute: string;
  /** The `[media] output_dir` of the person's cli.toml: a path inside the project. */
  outputDir: string;
  imageMaxCostUsd: number;
  videoMaxCostUsd: number;
  videoMaxWaitMs: number;
  sessionMaxCostUsd: number;
  spend: SessionSpend;
  /** Where relay text goes before a result is made of it. */
  display: Display;
  pollMs?: number;
  clock?: Clock;
  /** How long `videos:estimate` may take (and `jobs:cancel`). Default 5000. */
  estimateTimeoutMs?: number;
  /** Test seams: the time and the random part of a file name. */
  now?: () => Date;
  rand?: () => string;
}

const EPSILON = 1e-9;

export function createSessionSpend(cap: number): SessionSpend {
  let committed = 0;
  let inflight = 0;
  return {
    spent: () => committed + inflight,
    reserve(usd) {
      const spent = committed + inflight;
      if (!Number.isFinite(usd) || usd <= 0 || spent + usd > cap + EPSILON) {
        return { ok: false, spent, cap };
      }
      inflight += usd;
      let open = true;
      return {
        ok: true,
        commit() {
          if (!open) return;
          open = false;
          inflight -= usd;
          committed += usd;
        },
        release() {
          if (!open) return;
          open = false;
          inflight -= usd;
        },
      };
    },
  };
}

export function usd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** "$2.00 of $10.00": what the session has spent against its limit. */
export function spentLine(port: MediaPort): string {
  return `${usd(port.spend.spent())} of ${usd(port.sessionMaxCostUsd)}`;
}

// ---------------------------------------------------------------- what a file is

const ascii = (b: Uint8Array, at: number, s: string): boolean =>
  b.length >= at + s.length && [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

/** ISO base media brands of a video file. (Not heic/avif images, not audio, not QuickTime.) */
const MP4_BRANDS = /^(isom|iso[2-9a-z]|mp4[12]|mp71|avc1|dash|msdh|M4V |mmp4|f4v |MSNV)$/;

const EXTS = {
  image: ['png', 'jpg', 'webp'],
  video: ['mp4', 'webm'],
} as const;

export type MediaKind = 'image' | 'video';

/**
 * What the first bytes say a file is. PNG, JPEG, WebP, MP4 and WebM are the whole list: SVG (scripts), GIF, HEIC,
 * audio, QuickTime, Matroska, executables and anything else are `undefined`.
 */
export function sniffMedia(
  head: Uint8Array,
): { kind: MediaKind; ext: 'png' | 'jpg' | 'webp' | 'mp4' | 'webm' } | undefined {
  const b = head;
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v))
    return { kind: 'image', ext: 'png' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
    return { kind: 'image', ext: 'jpg' };
  if (b.length >= 12 && ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP'))
    return { kind: 'image', ext: 'webp' };
  if (b.length >= 12 && ascii(b, 4, 'ftyp')) {
    const brand = String.fromCharCode(
      b[8] as number,
      b[9] as number,
      b[10] as number,
      b[11] as number,
    );
    if (MP4_BRANDS.test(brand)) return { kind: 'video', ext: 'mp4' };
    return undefined;
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    // the EBML header names the document type; Matroska files use the same first bytes
    for (let i = 4; i + 4 <= b.length; i++)
      if (ascii(b, i, 'webm')) return { kind: 'video', ext: 'webm' };
  }
  return undefined;
}

/** `image-20261227T101500Z-ab12cd34.png`. Nothing in it comes from the model or the relay. */
export function mediaFileName(kind: MediaKind, ext: string, now: Date, rand: () => string): string {
  if (!(EXTS[kind] as readonly string[]).includes(ext)) throw new TypeError('bad extension');
  const r = rand();
  if (!/^[0-9a-f]{8}$/.test(r)) throw new TypeError('bad random part');
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return `${kind}-${stamp}-${r}.${ext}`;
}

const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
} as const;

function sizeText(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.ceil(bytes / 1024))} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------- errors from the relay are data

export interface Failure {
  /** Safe to show: cleaned, redacted, cut. */
  text: string;
  /** The request may have been made (and billed): it must not be sent again, and it stays counted. */
  unknown: boolean;
  aborted: boolean;
}

/** Text from outside, made fit for a result: terminal and escape sequences out, secrets redacted, cut. */
export function relayText(display: Display, s: string, max = MAX_RELAY_TEXT): string {
  return capText(display.render(s), max).text;
}

export function failureOf(e: unknown, display: Display): Failure {
  if (e instanceof Error && e.name === 'AbortError')
    return { text: 'the call was aborted', unknown: true, aborted: true };
  if (e instanceof RelayHttpError) {
    return {
      text: relayText(display, `the relay answered ${e.status} (${e.type}): ${e.message}`),
      unknown: e.outcomeUnknown,
      aborted: false,
    };
  }
  if (e instanceof RelayNetworkError) {
    return { text: relayText(display, e.message), unknown: e.outcomeUnknown, aborted: false };
  }
  // refused by the client before any request was made
  if (e instanceof TypeError)
    return { text: 'the request could not be made', unknown: false, aborted: false };
  return { text: 'an unexpected error', unknown: true, aborted: false };
}

export const LOST_ANSWER =
  'Outcome unknown: it is not known whether the relay made (and billed) this: the answer was lost. It was NOT sent again, and its cost limit stays counted against the session limit. Look at your relay usage before trying again.';

// ---------------------------------------------------------------- the output directory

export type OutputDir =
  { ok: true; real: string; shown: string; missing: boolean } | { ok: false; error: string };

/**
 * Where files go: the person's output directory, resolved through the workspace like a write. Inside the project
 * (not the project itself), no symbolic link out, no protected or configuration location, and at most one level
 * that does not exist yet. Reads the disk, changes nothing.
 */
export async function planOutputDir(ctx: ToolContext, port: MediaPort): Promise<OutputDir> {
  const no = (error: string): OutputDir => ({ ok: false, error });
  let v;
  try {
    v = await ctx.workspace.resolve(port.outputDir, 'write');
  } catch {
    return no('the output directory could not be checked');
  }
  if (!v.ok) return no(`the output directory cannot be used: ${v.message}`);
  if (v.flags.length > 0 || !v.inside || v.real === ctx.workspace.root) {
    return no(
      `the output directory cannot be used: it must be a plain directory inside the project (${v.flags.join(', ') || 'not inside the project'})`,
    );
  }
  let missing = false;
  try {
    const st = await lstat(v.real);
    if (st.isSymbolicLink() || !st.isDirectory())
      return no('the output directory cannot be used: it exists and is not a directory');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      return no('the output directory could not be checked');
    missing = true;
    try {
      const st = await lstat(dirname(v.real));
      if (st.isSymbolicLink() || !st.isDirectory())
        return no('the output directory cannot be used: its parent is not a directory');
    } catch {
      return no('the output directory cannot be used: only one new directory level is created');
    }
  }
  return { ok: true, real: v.real, shown: displayPath(ctx.workspace.root, v.real), missing };
}

/** Creates the directory when it is missing (one level) and checks it is the directory that was approved. */
export async function prepareOutputDir(
  ctx: ToolContext,
  dir: Extract<OutputDir, { ok: true }>,
): Promise<string | undefined> {
  try {
    if (dir.missing) {
      try {
        await mkdir(dir.real);
        ctx.checkpoint.noteDirCreated(dir.real);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    return (await dirIsStill(dir.real)) ? undefined : 'the output directory changed';
  } catch {
    return 'the output directory could not be created';
  }
}

/** The directory is still the real directory it was: not replaced by a link, not renamed. */
async function dirIsStill(real: string): Promise<boolean> {
  try {
    const st = await lstat(real);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return (await realpath(real)) === real;
  } catch {
    return false;
  }
}

/** Removes a directory made for a call that then sent nothing (best effort; it is empty or it stays). */
export async function dropNewDir(dir: Extract<OutputDir, { ok: true }>): Promise<void> {
  if (dir.missing) await rmdir(dir.real).catch(() => undefined);
}

// ---------------------------------------------------------------- saving

export type Saved =
  | { ok: true; name: string; ext: string; bytes: number; text: string; note: string }
  | { ok: false; error: string; aborted: boolean };

/**
 * Downloads `fileId` into a temp file in `dir`, checks what it is, and gives it its name. Never replaces a file.
 * On every failure the temp file is gone.
 */
export async function saveDownload(
  ctx: ToolContext,
  port: MediaPort,
  o: { kind: MediaKind; fileId: string; maxBytes: number; dir: Extract<OutputDir, { ok: true }> },
): Promise<Saved> {
  const bad = (error: string, aborted = false): Saved => ({ ok: false, error, aborted });
  const dir = o.dir.real;
  if (!(await dirIsStill(dir)))
    return bad('the output directory changed while the file was being made');
  let tmp = '';
  const drop = (): Promise<void> => unlink(tmp).catch(() => undefined);
  let got: { bytes: number; head: Uint8Array } | undefined;
  // A 401 means the relay restarted with a new token (the port has found it again by now): the download is tried once
  // more, into a NEW empty temp file (the client removes the one it was given when it fails).
  for (let attempt = 0; got === undefined; attempt++) {
    tmp = join(dir, `.frapto-${randomBytes(8).toString('hex')}.tmp`);
    try {
      const fh = await open(
        tmp,
        fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0),
        0o600,
      );
      await fh.close();
    } catch {
      return bad('a temporary file could not be created in the output directory');
    }
    try {
      got = await port.client.downloadFile(o.fileId, {
        maxBytes: o.maxBytes,
        destPath: tmp,
        signal: ctx.signal,
      });
    } catch (e) {
      await drop();
      if (attempt === 0 && e instanceof RelayHttpError && e.status === 401 && !ctx.signal.aborted)
        continue;
      const f = failureOf(e, port.display);
      return bad(`the file could not be downloaded: ${f.text}`, f.aborted);
    }
  }
  const sniffed = sniffMedia(got.head);
  if (sniffed === undefined || sniffed.kind !== o.kind) {
    await drop();
    return bad(
      `the file the relay sent is not ${o.kind === 'image' ? 'an image' : 'a video'} (its first bytes are not a ${o.kind === 'image' ? 'PNG, JPEG or WebP' : 'MP4 or WebM'} file); it was deleted`,
    );
  }
  if (!(await dirIsStill(dir))) {
    await drop();
    return bad('the output directory changed while the file was being made');
  }
  const now = port.now ?? ((): Date => new Date());
  const rand = port.rand ?? ((): string => randomBytes(4).toString('hex'));
  for (let i = 0; i < NAME_TRIES; i++) {
    const name = mediaFileName(o.kind, sniffed.ext, now(), rand);
    const final = join(dir, name);
    try {
      await ctx.checkpoint.beforeWrite(final);
    } catch {
      await drop();
      return bad('the checkpoint refused this write, so the file was not kept');
    }
    try {
      await link(tmp, final);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      // a file system without hard links: copy, still refusing a name that exists
      try {
        await copyFile(tmp, final, fsc.COPYFILE_EXCL);
      } catch (e2) {
        if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') continue;
        await drop();
        return bad('the file could not be saved in the output directory');
      }
    }
    await drop();
    let note = '';
    try {
      await ctx.checkpoint.afterWrite(final);
    } catch {
      note =
        ' The file WAS saved, but the checkpoint could not record it, so /undo may not remove it.';
    }
    const text = `saved: ${o.dir.shown}/${name} (${MIME[sniffed.ext]}, ${sizeText(got.bytes)})`;
    return { ok: true, name, ext: sniffed.ext, bytes: got.bytes, text, note };
  }
  await drop();
  return bad('no free file name was found in the output directory (a file is never replaced)');
}

// ---------------------------------------------------------------- the approval text

/** `escapeForDisplay(text).text.length`: what the approval screen will have to hold. */
const shownLength = (s: string): number => escapeForDisplay(s).text.length;

/**
 * The lines of the approval summary, then the prompt as far as it fits the screen once hidden characters are shown
 * escaped (the loop does that, so the text is returned raw). `cut` is true when the prompt did not fit whole.
 */
export function summaryWithPrompt(head: string, prompt: string): { text: string; cut: boolean } {
  const header = `${head}\nPrompt (${prompt.length} characters):\n`;
  const room = SUMMARY_BUDGET_CHARS - shownLength(header);
  if (shownLength(prompt) <= room) return { text: header + prompt, cut: false };
  let keep = Math.max(0, Math.min(prompt.length, room));
  const note = (k: number): string =>
    `\n… [prompt cut: the first ${k} of ${prompt.length} characters are shown]`;
  let shown = cutText(prompt, keep);
  while (keep > 0 && shownLength(shown) + shownLength(note(keep)) > room) {
    keep = Math.floor(keep * 0.8);
    shown = cutText(prompt, keep);
  }
  return { text: header + shown + note(shown.length), cut: true };
}

// ---------------------------------------------------------------- arguments

export function checkPrompt(prompt: string): void {
  if (prompt.trim() === '') throw new ToolArgError('"prompt" must not be empty');
  if (prompt.length > MAX_PROMPT_CHARS)
    throw new ToolArgError(`"prompt" is longer than ${MAX_PROMPT_CHARS} characters`);
  if (!isWellFormedText(prompt)) throw new ToolArgError('"prompt" is not valid Unicode text');
  if (prompt.includes('\0')) throw new ToolArgError('"prompt" contains a NUL character');
}

export function oneOf<T extends string>(
  o: Record<string, unknown>,
  key: string,
  list: readonly T[],
): T | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v))
    throw new ToolArgError(`"${key}" must be one of: ${list.join(', ')}`);
  return v as T;
}
