// SPDX-License-Identifier: Apache-2.0
//
// `write_file`: create a text file, or replace one completely.
//
// The text is written exactly as given: UTF-8, no newline added, no BOM added, no line ending conversion, no
// Unicode normalisation. The preview (diff, fingerprint, flags) and the way the write is carried out are in
// writeCommon.ts. Rules that belong to this tool:
//   * An existing file is only replaced when it is a regular, writable, non-binary file of at most 2 MiB: the
//     person approving has to be able to see what is lost.
//   * Content must be well-formed Unicode without NUL, at most 2 MiB as UTF-8.
//   * Writing the same bytes again changes nothing (no new inode, same mtime) and is reported as such, so a call
//     that is repeated because its outcome was unknown is harmless.
//   * What else changes besides the text is said in the preview: line ending style, a dropped or added BOM, bytes
//     that were not valid UTF-8, hard links, hidden characters in the new text (counted over all of it, also
//     where the diff is cut), and the flags of the path.

import { MAX_WRITE_BYTES } from '../limits.js';
import {
  ToolArgError,
  type ActionSummary,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from '../types.js';
import {
  argsObject,
  isWellFormedText,
  displayPath,
  type OkVerdict,
  plural,
  requiredString,
} from './common.js';
import { diffPreview, makeDiff } from './diff.js';
import { sha256 } from './fsutil.js';
import {
  EOL_NAMES,
  countUnsafeChars,
  decodeBytes,
  describePlan,
  eolStats,
  finishPlan,
  hiddenCharsNote,
  introducedMarker,
  lineCount,
  markerError,
  readExisting,
  resolveForWrite,
  runPlan,
  shortPath,
  stripBom,
  type Blind,
  type PlanResult,
} from './writeCommon.js';

interface WriteFileArgs {
  path: string;
  content: string;
}

/** `content` checked for what a text file can hold; shared with the argument parser. */
function checkContent(content: string): void {
  if (!isWellFormedText(content)) {
    throw new ToolArgError('"content" is not valid Unicode text (it holds a lone surrogate)');
  }
  if (content.includes('\0')) {
    throw new ToolArgError('"content" contains a NUL character; write_file writes text files only');
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_WRITE_BYTES) {
    throw new ToolArgError(
      `"content" is ${bytes} bytes; write_file writes at most ${MAX_WRITE_BYTES} bytes (2 MiB) at once`,
    );
  }
}

async function plan(args: WriteFileArgs, ctx: ToolContext): Promise<PlanResult> {
  const target = await resolveForWrite(ctx, args.path);
  if (!target.ok) return { ok: false, error: target.error };
  const r = await planResolved(args, ctx, target.verdict);
  return r.ok ? r : { ...r, verdict: target.verdict };
}

async function planResolved(
  args: WriteFileArgs,
  ctx: ToolContext,
  verdict: OkVerdict,
): Promise<PlanResult> {
  const existing = await readExisting(verdict.real);
  if (existing.kind === 'refused') return { ok: false, error: existing.error };

  const after = Buffer.from(args.content, 'utf8');
  const afterText = stripBom(args.content);
  const notes: string[] = [];
  let before = { body: '', bom: false, valid: true };
  if (existing.kind === 'file') {
    const d = decodeBytes(existing.bytes);
    const s = stripBom(d.text);
    before = { body: s.body, bom: s.bom, valid: d.valid };
    const marker = introducedMarker(before.body, afterText.body);
    if (marker !== undefined) return { ok: false, error: markerError(marker) };
    if (!d.valid) {
      notes.push(
        'the existing file is not valid UTF-8; its invalid bytes are shown as U+FFFD in the diff and are replaced by this write',
      );
    }
    if (before.bom && !afterText.bom)
      notes.push('the UTF-8 BOM at the start of the file is removed');
    if (!before.bom && afterText.bom) notes.push('a UTF-8 BOM is added at the start of the file');
    const eb = eolStats(before.body).kind;
    const ea = eolStats(afterText.body).kind;
    if (eb !== 'none' && ea !== 'none' && eb !== ea) {
      notes.push(`line endings change from ${EOL_NAMES[eb]} to ${EOL_NAMES[ea]}`);
    }
  }
  const hidden = hiddenCharsNote(countUnsafeChars(args.content));
  if (hidden !== undefined) notes.push(hidden);

  // CRLF on both sides would drown the diff in carriage returns: compare the text without them. A change of
  // style is in the notes, and a plain comparison shows it when only one side has CRs.
  const bothCrlf =
    existing.kind === 'file' &&
    eolStats(before.body).kind === 'crlf' &&
    eolStats(afterText.body).kind === 'crlf';
  const flat = (s: string): string => (bothCrlf ? s.replaceAll('\r\n', '\n') : s);
  const shown = displayOf(ctx, verdict.real);
  const noop = existing.kind === 'file' && existing.bytes.equals(after);
  const preview = noop
    ? diffPreview('', '', shown)
    : diffPreview(flat(before.body), flat(afterText.body), shown);

  const bytes = after.length;
  const lines = lineCount(args.content);
  return finishPlan('write_file', ctx, verdict, existing, {
    after,
    preview,
    headline: (p) =>
      noop
        ? `No change to ${p}: the file already has exactly this content`
        : existing.kind === 'absent'
          ? `Create new file ${p} (${plural(bytes, 'byte')}, ${plural(lines, 'line')})`
          : `Overwrite ${p} (${plural(lineCount(before.body), 'line')} → ${plural(lines, 'line')}, ${plural(bytes, 'byte')})`,
    notes,
    done: (p, created) =>
      `${existing.kind === 'absent' ? 'Created' : 'Overwrote'} ${p} (${plural(bytes, 'byte')}, ${plural(lines, 'line')}).` +
      (created.length > 0
        ? ` Created ${plural(created.length, 'directory', 'directories')} for it.`
        : ''),
  });
}

/** What the preview says about this call when the file cannot be looked at before approval (see writeCommon.ts). */
function blindOf(args: WriteFileArgs): Blind {
  const bytes = Buffer.byteLength(args.content, 'utf8');
  const hidden = hiddenCharsNote(countUnsafeChars(args.content));
  return {
    tool: 'write_file',
    key: sha256(JSON.stringify([args.path, args.content])),
    headline: (p) =>
      `Write ${p} (${plural(bytes, 'byte')}, ${plural(lineCount(args.content), 'line')}), replacing or creating it`,
    diff: (p) => makeDiff('', args.content, p),
    notes: hidden !== undefined ? [hidden] : [],
  };
}

function displayOf(ctx: ToolContext, real: string): string {
  return shortPath(displayPath(ctx.workspace.root, real));
}

export const writeFileTool: Tool<WriteFileArgs> = {
  name: 'write_file',
  description:
    'Create a text file, or replace an existing one completely, with exactly the `content` given (UTF-8; no ' +
    'newline, BOM or line ending conversion is added). Missing parent directories inside the workspace are ' +
    'created. To change part of a file use edit_file instead: it is safer and shows a smaller diff. An ' +
    'existing file is replaced atomically and keeps its permissions; a read-only file, a binary file, a file ' +
    'over 2 MiB, a special file and protected locations (secrets, SSH keys, Frapto configuration) are refused, ' +
    'and so is a path that goes through a symbolic link leading outside the workspace. Content over 2 MiB is ' +
    'refused. Do not write placeholders such as `[redacted]` that earlier tool output showed in place of real ' +
    'text: they are not file content. The change is shown to the user as a diff before it is made; if the file ' +
    'changes in between, nothing is written and you must read it again. Writing the same content again is ' +
    'harmless.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File to write, relative to the workspace root or absolute.',
      },
      content: {
        type: 'string',
        description: 'The complete new content of the file, exactly as it should be on disk.',
      },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  kind: 'write',
  trust: 'local',
  parse(args: unknown): WriteFileArgs {
    const o = argsObject(args, ['path', 'content']);
    const path = requiredString(o, 'path');
    const content = o['content'];
    if (content === undefined) throw new ToolArgError('"content" is required');
    if (typeof content !== 'string') throw new ToolArgError('"content" must be a string');
    checkContent(content);
    return { path, content };
  },
  async describe(args: WriteFileArgs, ctx: ToolContext): Promise<ActionSummary> {
    return describePlan(
      (c) => plan(args, c),
      ctx,
      () => blindOf(args),
    );
  },
  async run(args: WriteFileArgs, ctx: ToolContext): Promise<ToolOutput> {
    return runPlan(
      (c) => plan(args, c),
      ctx,
      () => blindOf(args),
    );
  },
};
