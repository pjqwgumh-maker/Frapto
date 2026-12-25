// SPDX-License-Identifier: Apache-2.0
//
// `edit_file`: replace a piece of text in an existing file.
//
// MATCHING (what the model must be able to rely on)
//   * old_string is plain text compared with the RAW bytes of the file, which the tool reads itself (decoded as
//     strict UTF-8). It is never compared with what read_file or grep showed: those escape control and invisible
//     characters and cut long lines, so a copy of their output is not the file's text. A mismatch caused by that
//     is explained in the error.
//   * No regular expressions anywhere (`indexOf`), and new_string is inserted as is: `$&`, `$1`, `$$` are text
//     (the replacement is built from slices, never by String.replace).
//   * Unicode is NOT normalised: an NFC old_string does not match NFD text in the file, or the other way round.
//     Normalising would either change the file's normalisation form at the edit or hide what is written; the
//     error says when the text exists in the other form.
//   * Exactly one match is required unless replace_all is set. Matches may overlap for the purpose of counting
//     ("aa" in "aaa" is two matches, so ambiguous); replace_all replaces non-overlapping matches left to right.
//   * Zero matches, several matches without replace_all, an empty old_string and old_string === new_string are
//     errors that write nothing. The errors give counts, line numbers and hints, never the file's text.
//
// LINE ENDINGS, BOM, END OF FILE
//   * A file whose every line end is CRLF is edited in LF space: CRLF in old_string / new_string is the same as
//     LF, and the result is written back with CRLF everywhere. A lone CR in either string is refused there.
//   * A file with no CRLF: CRLF in the strings is turned into LF first (the file would otherwise end up with
//     mixed endings). A file with only lone CRs is edited byte for byte.
//   * A file with mixed line endings (CRLF together with LF or lone CR) is refused: there is no right answer
//     for the new line ends, and the person can see nothing of the difference in the preview.
//   * A UTF-8 BOM is not part of the text that is matched and is kept. The end of the file is whatever the
//     edit leaves: a final newline (or its absence) is never added or removed by the tool.
//   * Files over 2 MiB, binary files (NUL), UTF-16 and invalid UTF-8 are refused. So is an edit whose result
//     would be over 2 MiB (checked before it is built).
//   * Not idempotent by nature (an edit applied twice may apply twice): a retry is a new preview, and the error
//     for "not found" says when the file already contains new_string.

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
  optionalBool,
  plural,
  requiredString,
} from './common.js';
import { editDiffPreview, makeDiff } from './diff.js';
import { sha256 } from './fsutil.js';
import {
  EOL_NAMES,
  countUnsafeChars,
  decodeBytes,
  describePlan,
  eolStats,
  findDisplayMarker,
  finishPlan,
  hiddenCharsNote,
  introducedMarker,
  lineCount,
  markerNote,
  readExisting,
  resolveForWrite,
  runPlan,
  shortPath,
  stripBom,
  type Blind,
  type PlanResult,
} from './writeCommon.js';

interface EditFileArgs {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

const MAX_LISTED_LINES = 5;
const MAX_HINT_LINES = 3;

function checkText(name: string, s: string): void {
  if (!isWellFormedText(s))
    throw new ToolArgError(`"${name}" is not valid Unicode text (it holds a lone surrogate)`);
  if (s.includes('\0'))
    throw new ToolArgError(`"${name}" contains a NUL character; edit_file edits text files only`);
  const bytes = Buffer.byteLength(s, 'utf8');
  if (bytes > MAX_WRITE_BYTES) {
    throw new ToolArgError(
      `"${name}" is ${bytes} bytes; edit_file accepts at most ${MAX_WRITE_BYTES} bytes (2 MiB)`,
    );
  }
}

/** Where `needle` starts in `text`, every start (overlapping ones too); only the count and the first few are kept. */
function scan(text: string, needle: string): { count: number; first: number[] } {
  const first: number[] = [];
  let count = 0;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
    count++;
    if (first.length < MAX_LISTED_LINES) first.push(i);
  }
  return { count, first };
}

/** 1-based line numbers of the offsets (ascending), counting `\n`. */
function linesOf(text: string, offsets: readonly number[]): number[] {
  const out: number[] = [];
  let line = 1;
  let nl = text.indexOf('\n');
  for (const off of offsets) {
    // `nl` is the next line end not yet counted: one forward scan for all offsets
    while (nl !== -1 && nl < off) {
      line++;
      nl = text.indexOf('\n', nl + 1);
    }
    out.push(line);
  }
  return out;
}

/** "line 3" / "lines 1, 3": several matches on one line are one line number. */
const lineList = (lines: readonly number[]): string => {
  const distinct = [...new Set(lines)];
  return distinct.length === 1 ? `line ${distinct[0]}` : `lines ${distinct.join(', ')}`;
};

function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** Why there was no match, as far as it can be told without showing the file. */
function notFound(work: string, oldS: string, newS: string): string {
  const hints: string[] = [];
  const marker = findDisplayMarker(oldS);
  if (marker !== undefined) {
    hints.push(
      `old_string contains "${marker}", a placeholder that tool output shows in place of content it hid; it is not text of the file`,
    );
  }
  if (/\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]+\}|r)/.test(oldS)) {
    hints.push(
      'old_string contains an escape such as \\x1b, \\u202e or \\r: read_file and grep show control and invisible characters that way, ' +
        'the file holds the real character, so put that character in old_string',
    );
  }
  const forms = [oldS.normalize('NFC'), oldS.normalize('NFD')].filter((f) => f !== oldS);
  if (forms.some((f) => work.includes(f))) {
    hints.push(
      "the text exists in the file in a different Unicode normalization form (composed vs decomposed accents); edit_file matches exactly, so send old_string in the file's form (a base letter followed by a combining mark) or use a shorter old_string without those characters",
    );
  }
  const firstLine = oldS
    .split('\n')
    .find((l) => l.trim() !== '')
    ?.trim();
  if (firstLine !== undefined && oldS.includes('\n')) {
    const found = scan(work, firstLine);
    if (found.count > 0) {
      const lines = linesOf(work, found.first.slice(0, MAX_HINT_LINES));
      hints.push(
        `the first line of old_string appears at ${lineList(lines)} but the whole text does not match there: check indentation and the lines that follow`,
      );
    }
  }
  const collapsed = collapseWhitespace(oldS);
  if (collapsed !== '' && collapseWhitespace(work).includes(collapsed)) {
    hints.push(
      'the text matches when differences in whitespace (indentation, tabs vs spaces, line breaks) are ignored: copy the whitespace exactly',
    );
  }
  if (newS !== '' && work.includes(newS)) {
    hints.push('the file already contains new_string: this edit may already have been applied');
  }
  return (
    `old_string was not found in the file (${plural(lineCount(work), 'line')}). ` +
    'It must match the file exactly, including whitespace; use read_file to see the current text (control and invisible characters are shown as escapes there).' +
    (hints.length > 0 ? ` Hints: ${hints.join('; ')}.` : '')
  );
}

async function plan(args: EditFileArgs, ctx: ToolContext): Promise<PlanResult> {
  const target = await resolveForWrite(ctx, args.path);
  if (!target.ok) return { ok: false, error: target.error };
  const r = await planResolved(args, ctx, target);
  return r.ok ? r : { ...r, verdict: target.verdict };
}

async function planResolved(
  args: EditFileArgs,
  ctx: ToolContext,
  target: { ok: true; verdict: OkVerdict },
): Promise<PlanResult> {
  const existing = await readExisting(target.verdict.real);
  if (existing.kind === 'refused') return { ok: false, error: existing.error };
  if (existing.kind === 'absent') {
    return {
      ok: false,
      afterPreview: true,
      error:
        'the file does not exist; edit_file changes an existing file (use write_file to create one)',
    };
  }

  const decoded = decodeBytes(existing.bytes);
  if (!decoded.valid) {
    return {
      ok: false,
      error:
        'the file is not valid UTF-8, so it cannot be matched or rewritten safely; edit_file only changes UTF-8 text files',
    };
  }
  const { body, bom } = stripBom(decoded.text);
  const stats = eolStats(body);
  if (stats.kind === 'mixed') {
    return {
      ok: false,
      error:
        `the file has mixed line endings (${stats.crlf} CRLF, ${stats.lf} LF, ${stats.cr} lone CR); edit_file will not guess ` +
        'which to use for new lines. Make them uniform first with an approved command, or rewrite the file with write_file',
    };
  }
  const crlf = stats.kind === 'crlf';
  let oldS = args.old_string;
  let newS = args.new_string;
  if (stats.kind !== 'cr') {
    oldS = oldS.replaceAll('\r\n', '\n');
    newS = newS.replaceAll('\r\n', '\n');
  }
  if (crlf && (oldS.includes('\r') || newS.includes('\r'))) {
    return {
      ok: false,
      error:
        'old_string or new_string contains a lone carriage return, which this file (CRLF line endings) cannot hold next to its line ends',
    };
  }
  if (oldS === newS) {
    return {
      ok: false,
      error:
        'old_string and new_string are the same once line endings are taken into account: there is no change to make',
    };
  }

  const work = crlf ? body.replaceAll('\r\n', '\n') : body;
  const found = scan(work, oldS);
  if (found.count === 0)
    return { ok: false, afterPreview: true, error: notFound(work, oldS, newS) };
  if (found.count > 1 && args.replace_all !== true) {
    return {
      ok: false,
      afterPreview: true,
      error:
        `old_string matches ${found.count} places (${lineList(linesOf(work, found.first))}${found.count > found.first.length ? ', ...' : ''}); ` +
        'it must match exactly one. Add more of the surrounding text to old_string to make it unique, or set replace_all to true to replace every occurrence.',
    };
  }

  // build the new text from slices: no String.replace, so nothing in new_string is interpreted
  const matches: number[] = [];
  if (args.replace_all === true) {
    for (let i = work.indexOf(oldS); i !== -1; i = work.indexOf(oldS, i + oldS.length))
      matches.push(i);
  } else {
    matches.push(found.first[0] as number);
  }
  // the size of the result, worked out before it is built (a CRLF file gets a CR for every LF written)
  const lfCount = (t: string): number => {
    let n = 0;
    for (let i = t.indexOf('\n'); i !== -1; i = t.indexOf('\n', i + 1)) n++;
    return n;
  };
  const bytesOf = (t: string): number => Buffer.byteLength(t, 'utf8') + (crlf ? lfCount(t) : 0);
  const predicted =
    (bom ? 3 : 0) + bytesOf(work) + matches.length * (bytesOf(newS) - bytesOf(oldS));
  if (predicted > MAX_WRITE_BYTES) {
    return {
      ok: false,
      error: `the edited file would be larger than 2 MiB (about ${predicted} bytes); edit_file does not make files that large`,
    };
  }
  const pieces: string[] = [];
  let at = 0;
  for (const m of matches) {
    pieces.push(work.slice(at, m), newS);
    at = m + oldS.length;
  }
  pieces.push(work.slice(at));
  const afterWork = pieces.join('');
  const afterBody = crlf ? afterWork.replaceAll('\n', '\r\n') : afterWork;
  if (eolStats(afterBody).kind === 'mixed') {
    return {
      ok: false,
      error:
        `the edit would leave the file with mixed line endings: the file uses ${EOL_NAMES[stats.kind]} and new_string ` +
        'uses another line ending (LF, CRLF or a lone CR). Use the line endings of the file in new_string.',
    };
  }
  const marker = introducedMarker(work, afterWork);
  const after = Buffer.from((bom ? '\ufeff' : '') + afterBody, 'utf8');
  if (after.length > MAX_WRITE_BYTES) {
    return {
      ok: false,
      error: 'the edited file would be larger than 2 MiB; edit_file does not make files that large',
    };
  }

  const notes: string[] = [];
  if (crlf)
    notes.push(
      `the file uses ${EOL_NAMES.crlf} line endings: they are kept (the diff is shown without them)`,
    );
  if (bom) notes.push('the UTF-8 BOM at the start of the file is kept');
  if (marker !== undefined) notes.push(markerNote(marker));
  const hidden = hiddenCharsNote(countUnsafeChars(newS) * matches.length);
  if (hidden !== undefined) notes.push(hidden);
  const lines = linesOf(work, matches);
  const distinct = [...new Set(lines)];
  const where = `${lineList(distinct.slice(0, MAX_LISTED_LINES))}${distinct.length > MAX_LISTED_LINES ? ', ...' : ''}`;
  return finishPlan('edit_file', ctx, target.verdict, existing, {
    after,
    preview: editDiffPreview(
      work,
      matches,
      oldS.length,
      newS,
      shortPath(displayPath(ctx.workspace.root, target.verdict.real)),
    ),
    headline: (p) => `Edit ${p}: replace ${plural(matches.length, 'occurrence')} (${where})`,
    notes,
    done: (p) =>
      `Edited ${p}: replaced ${plural(matches.length, 'occurrence')} at ${where}. The file now has ${plural(lineCount(afterWork), 'line')}.`,
  });
}

/** What the preview says about this call when the file cannot be looked at before approval (see writeCommon.ts). */
function blindOf(args: EditFileArgs): Blind {
  const hidden = hiddenCharsNote(countUnsafeChars(args.new_string));
  return {
    tool: 'edit_file',
    key: sha256(
      JSON.stringify([args.path, args.old_string, args.new_string, args.replace_all === true]),
    ),
    headline: (shown) =>
      `Edit ${shown}: replace ${args.replace_all === true ? 'every occurrence' : 'one occurrence'} of the text below`,
    diff: (shown) => makeDiff(args.old_string, args.new_string, shown),
    notes: hidden !== undefined ? [hidden] : [],
  };
}

export const editFileTool: Tool<EditFileArgs> = {
  name: 'edit_file',
  description:
    'Replace text in an existing file. `old_string` must match the file EXACTLY (plain text, not a regular ' +
    'expression: every character counts, including whitespace and line breaks) and must be unique in the file, ' +
    'or the edit is refused with the number of matches and their line numbers: include enough surrounding ' +
    'lines to make it unique, or set `replace_all` to replace every occurrence. `new_string` is inserted as it ' +
    'is (`$&` and `$1` are ordinary text). Empty `new_string` deletes the text. Match against the real text of ' +
    'the file: read_file and grep show control and invisible characters as escapes (`\\x1b`, `\\u202e`), cut long ' +
    'lines and may show `[redacted]` in place of secrets; do not copy such markers into `old_string` or ' +
    '`new_string`, and never type a rewritten line that contained a hidden value. Unicode is compared exactly ' +
    '(composed and decomposed accents differ). CRLF files keep their CRLF line endings (use plain newlines in ' +
    'the strings), a UTF-8 BOM is kept, and a final newline is neither added nor removed. Files with mixed line ' +
    'endings, binary files, files that are not valid UTF-8 and files over 2 MiB are refused, and so are ' +
    'read-only files and protected locations. The edit is shown to the user as a diff first; if the file ' +
    'changes in between nothing is written and you must read it again. An edit is not idempotent: after it ' +
    'succeeded do not repeat it.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File to edit, relative to the workspace root or absolute.',
      },
      old_string: {
        type: 'string',
        description:
          'The exact text to replace. Must be unique in the file unless replace_all is true. Not empty.',
      },
      new_string: {
        type: 'string',
        description:
          'The text to put in its place. Must differ from old_string. May be empty to delete.',
      },
      replace_all: {
        type: 'boolean',
        description: 'Replace every occurrence of old_string. Default false.',
      },
    },
    required: ['path', 'old_string', 'new_string'],
    additionalProperties: false,
  },
  kind: 'write',
  trust: 'local',
  parse(args: unknown): EditFileArgs {
    const o = argsObject(args, ['path', 'old_string', 'new_string', 'replace_all']);
    const path = requiredString(o, 'path');
    const oldS = o['old_string'];
    const newS = o['new_string'];
    if (oldS === undefined) throw new ToolArgError('"old_string" is required');
    if (typeof oldS !== 'string') throw new ToolArgError('"old_string" must be a string');
    if (oldS === '') {
      throw new ToolArgError('"old_string" must not be empty (to create a file use write_file)');
    }
    if (newS === undefined) throw new ToolArgError('"new_string" is required');
    if (typeof newS !== 'string') throw new ToolArgError('"new_string" must be a string');
    checkText('old_string', oldS);
    checkText('new_string', newS);
    if (oldS === newS)
      throw new ToolArgError(
        '"old_string" and "new_string" are the same: there is no change to make',
      );
    const replaceAll = optionalBool(o, 'replace_all');
    return {
      path,
      old_string: oldS,
      new_string: newS,
      ...(replaceAll !== undefined ? { replace_all: replaceAll } : {}),
    };
  },
  async describe(args: EditFileArgs, ctx: ToolContext): Promise<ActionSummary> {
    return describePlan(
      (c) => plan(args, c),
      ctx,
      () => blindOf(args),
    );
  },
  async run(args: EditFileArgs, ctx: ToolContext): Promise<ToolOutput> {
    return runPlan(
      (c) => plan(args, c),
      ctx,
      () => blindOf(args),
    );
  },
};
