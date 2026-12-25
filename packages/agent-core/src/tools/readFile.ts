// SPDX-License-Identifier: Apache-2.0
//
// `read_file`: a numbered window of a text file.
//
// How the window is read: the file is read in 64 KiB chunks into ONE reused buffer and cut into lines by the
// byte 0x0A (which never occurs inside a multi-byte UTF-8 sequence, so a character can straddle a chunk boundary
// without harm: lines are assembled from bytes and decoded whole). Lines before `offset` are only counted. A line
// inside the window keeps at most `readMaxLineChars x 4 + 4` bytes, so a one-line 50 MiB file costs a few KiB;
// the rest of such a line is counted, not kept. The scan stops as soon as the window is complete (a file of any
// size can be read near its start), and never goes past `maxReadBytes x 256` bytes (default 256 MiB) so an
// offset deep inside a huge file ends in an explicit error and not in a long silence.
//
// Rules for the text: 1-based line numbers; `\n` and `\r\n` end a line (a single `\r` in the middle of a line is
// data); a file without a final newline has its last line, a file with one has no empty extra line; a UTF-8 BOM at
// the start of the file is dropped; bytes that are not valid UTF-8 become U+FFFD and the result says so (only
// when such a line is in the window); a NUL byte anywhere in what was scanned means a binary file, which is
// refused with its size and without any of its bytes.
//
// The file is opened by its REAL path with `openRegularRead`: O_NOFOLLOW, no FIFO or device, and (Linux) the
// descriptor must live where the path says. A file that changes while it is read gives what the descriptor
// sees: a shorter file ends the window early, a longer one is read to the point the window needs.

import type { FileHandle } from 'node:fs/promises';
import type { ActionSummary, Tool, ToolContext, ToolOutput } from '../types.js';
import {
  ABORTED_TEXT,
  argsObject,
  bodyBudget,
  cutText,
  describedPath,
  displayPath,
  escapeText,
  optionalInt,
  plural,
  requiredString,
  resolveForRead,
} from './common.js';
import {
  NotRegularFileError,
  PathChangedError,
  describeFsError,
  openRegularRead,
} from './fsutil.js';

export const READ_MAX_LINES = 5000;
const CHUNK_BYTES = 64 * 1024;
const SCAN_FACTOR = 256;
const BOM = [0xef, 0xbb, 0xbf];

interface ReadFileArgs {
  path: string;
  offset?: number;
  limit?: number;
}

interface Row {
  n: number;
  text: string;
}

type Outcome =
  | { kind: 'binary'; utf16: boolean }
  | { kind: 'aborted' }
  | { kind: 'too_far' }
  | {
      kind: 'ok';
      rows: Row[];
      /** Last line number of the file, known only when the end of the file was reached. */
      totalLines: number | undefined;
      stoppedBy: 'limit' | 'output' | 'scan' | 'eof';
      invalid: boolean;
    };

/** `buf` without a trailing UTF-8 sequence that is cut short (the line was cut at a byte count). */
function trimIncompleteUtf8(buf: Buffer): Buffer {
  let i = buf.length - 1;
  let back = 0;
  while (i >= 0 && back < 4 && ((buf[i] as number) & 0xc0) === 0x80) {
    i--;
    back++;
  }
  if (i < 0) return buf.subarray(0, 0);
  const lead = buf[i] as number;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return back + 1 < need ? buf.subarray(0, i) : buf;
}

async function fill(handle: FileHandle, buf: Buffer, position: number): Promise<number> {
  let got = 0;
  while (got < buf.length) {
    const { bytesRead } = await handle.read(buf, got, buf.length - got, position + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got;
}

async function scanWindow(
  handle: FileHandle,
  o: {
    offset: number;
    limit: number;
    maxLineChars: number;
    budgetChars: number;
    scanLimit: number;
    signal: AbortSignal;
  },
): Promise<Outcome> {
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const lenient = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  const maxRetain = o.maxLineChars * 4 + 4;
  const rows: Row[] = [];
  let outChars = 0;
  let invalid = false;

  let lineNo = 1;
  let pos = 0;
  let n = 0;
  let i = 0;
  let parts: Buffer[] = [];
  let retained = 0;
  let lineBytes = 0;
  let lastByte = -1;
  const lastLine = o.offset + o.limit - 1;
  const inWindow = (): boolean => lineNo >= o.offset && lineNo <= lastLine;

  /** Decodes the line just ended (only called for a line in the window). Returns false when the output is full. */
  const finishLine = (): boolean => {
    let bytes: Buffer = Buffer.concat(parts);
    let total = lineBytes;
    if (lastByte === 13 && total > 0) {
      total--;
      if (retained > total) bytes = bytes.subarray(0, bytes.length - 1);
    }
    const bytesCut = total > bytes.length;
    if (bytesCut) bytes = trimIncompleteUtf8(bytes);
    let text: string;
    try {
      text = strict.decode(bytes);
    } catch {
      text = lenient.decode(bytes);
      invalid = true;
    }
    const cut = cutText(text, o.maxLineChars);
    // control characters are shown as escapes (a lone CR would become a newline in the loop and forge a line)
    const shown =
      cut.length < text.length || bytesCut
        ? `${escapeText(cut)}… [line truncated: ${total} bytes in the line]`
        : escapeText(text);
    const cost = String(lineNo).length + shown.length + 2;
    if (rows.length > 0 && outChars + cost > o.budgetChars) return false;
    rows.push({ n: lineNo, text: shown });
    outChars += cost;
    return true;
  };

  const resetLine = (): void => {
    parts = [];
    retained = 0;
    lineBytes = 0;
    lastByte = -1;
  };

  for (;;) {
    if (o.signal.aborted) return { kind: 'aborted' };
    n = await fill(handle, buf, pos);
    if (n === 0) break;
    const view = buf.subarray(0, n);
    if (view.indexOf(0) !== -1) {
      const utf16 =
        pos === 0 &&
        n >= 2 &&
        ((view[0] === 0xff && view[1] === 0xfe) || (view[0] === 0xfe && view[1] === 0xff));
      return { kind: 'binary', utf16 };
    }
    i = 0;
    if (pos === 0 && n >= 3 && view[0] === BOM[0] && view[1] === BOM[1] && view[2] === BOM[2])
      i = 3;
    pos += n;
    if (pos > o.scanLimit) {
      if (rows.length === 0) return { kind: 'too_far' };
      return { kind: 'ok', rows, totalLines: undefined, stoppedBy: 'scan', invalid };
    }
    while (i < n) {
      const nl = view.indexOf(10, i);
      const end = nl === -1 ? n : nl;
      const len = end - i;
      if (len > 0) {
        lineBytes += len;
        lastByte = view[end - 1] as number;
        if (inWindow() && retained < maxRetain) {
          const take = Math.min(len, maxRetain - retained);
          parts.push(Buffer.from(view.subarray(i, i + take)));
          retained += take;
        }
      }
      if (nl === -1) break; // the line goes on in the next chunk
      if (inWindow() && !finishLine()) {
        return { kind: 'ok', rows, totalLines: undefined, stoppedBy: 'output', invalid };
      }
      resetLine();
      lineNo++;
      i = nl + 1;
      if (lineNo > lastLine) {
        // the window is complete: is there anything after it?
        const more = i < n || (await fill(handle, buf, pos)) > 0;
        return {
          kind: 'ok',
          rows,
          totalLines: more ? undefined : lineNo - 1,
          stoppedBy: more ? 'limit' : 'eof',
          invalid,
        };
      }
    }
  }
  // end of the file: a last line without a newline still counts
  if (lineBytes > 0) {
    if (inWindow() && !finishLine()) {
      return { kind: 'ok', rows, totalLines: undefined, stoppedBy: 'output', invalid };
    }
    lineNo++;
  }
  return { kind: 'ok', rows, totalLines: lineNo - 1, stoppedBy: 'eof', invalid };
}

export const readFileTool: Tool<ReadFileArgs> = {
  name: 'read_file',
  description:
    'Read a text file. Each line comes back as `<line number><TAB><text>` (1-based). By default the first 2000 ' +
    'lines are returned; use `offset` (first line, 1-based) and `limit` (at most 5000) to read other parts: the ' +
    'last line of the result says whether the file continues and the `offset` to continue with. Lines longer ' +
    'than 2000 characters are cut (the cut is marked with the line length), and one result never exceeds about ' +
    '30,000 characters. Large files are fine: only the requested window is read. A UTF-8 BOM is dropped and CRLF ' +
    'is shown as a plain line end; bytes that are not valid UTF-8 are shown as U+FFFD and flagged with ' +
    '`(contains invalid UTF-8)`. Control characters other than TAB (a lone CR, ESC) and invisible or ' +
    'bidirectional characters are shown as escapes such as `\\r`, `\\x1b`, `\\u202e`, so the text is not ' +
    'byte-exact: never copy it into an edit that must match the file verbatim. Binary files (containing NUL ' +
    'bytes) are refused with their size. The path is ' +
    'relative to the workspace root or absolute; protected files (secrets, SSH keys, Frapto configuration) and ' +
    'symbolic links that lead outside the workspace are refused. For a directory use list_dir, to find text in ' +
    'many files use grep.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File to read, relative to the workspace root or absolute.',
      },
      offset: {
        type: 'integer',
        minimum: 1,
        description: 'First line to return, 1-based. Default 1.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: READ_MAX_LINES,
        description: 'Number of lines to return. Default 2000, at most 5000.',
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  kind: 'read',
  trust: 'local',
  parse(args: unknown): ReadFileArgs {
    const o = argsObject(args, ['path', 'offset', 'limit']);
    const path = requiredString(o, 'path');
    const offset = optionalInt(o, 'offset', 1);
    const limit = optionalInt(o, 'limit', 1);
    return {
      path,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  },
  async describe(args: ReadFileArgs, ctx: ToolContext): Promise<ActionSummary> {
    const window =
      args.offset !== undefined || args.limit !== undefined
        ? ` (from line ${args.offset ?? 1}${args.limit !== undefined ? `, ${plural(args.limit, 'line')}` : ''})`
        : '';
    return { summary: `Read ${args.path}${window}`, paths: [await describedPath(ctx, args.path)] };
  },
  async run(args: ReadFileArgs, ctx: ToolContext): Promise<ToolOutput> {
    if (ctx.signal.aborted) return { content: ABORTED_TEXT, isError: true };
    const target = await resolveForRead(ctx, args.path);
    if (!target.ok) return { content: target.error, isError: true };
    const real = target.verdict.real;

    const offset = args.offset ?? 1;
    const wanted = args.limit ?? Math.max(1, ctx.limits.readDefaultLines);
    const limit = Math.min(wanted, READ_MAX_LINES);
    const reduced = wanted > READ_MAX_LINES;

    let opened: Awaited<ReturnType<typeof openRegularRead>>;
    try {
      opened = await openRegularRead(real);
    } catch (e) {
      if (e instanceof NotRegularFileError) {
        return {
          content:
            e.kind === 'directory'
              ? 'the path is a directory (use list_dir to see what is in it)'
              : `cannot read: not a regular file (${e.kind})`,
          isError: true,
        };
      }
      if (e instanceof PathChangedError) {
        return {
          content: `the file changed while it was being opened (${e.message})`,
          isError: true,
        };
      }
      return { content: `the file cannot be read: ${describeFsError(e)}`, isError: true };
    }

    const { handle, stat } = opened;
    let out: Outcome;
    try {
      out = await scanWindow(handle, {
        offset,
        limit,
        maxLineChars: Math.max(1, ctx.limits.readMaxLineChars),
        budgetChars: bodyBudget(ctx.limits.maxToolResultChars),
        scanLimit: Math.max(1, ctx.limits.maxReadBytes) * SCAN_FACTOR,
        signal: ctx.signal,
      });
    } catch (e) {
      return { content: `the file cannot be read: ${describeFsError(e)}`, isError: true };
    } finally {
      await handle.close().catch(() => undefined);
    }

    switch (out.kind) {
      case 'aborted':
        return { content: ABORTED_TEXT, isError: true };
      case 'binary':
        return {
          content:
            `binary file, ${stat.size} bytes: not shown (${displayPath(ctx.workspace.root, real)})` +
            (out.utf16 ? '; it looks like UTF-16 text: convert it to UTF-8 first' : ''),
          isError: true,
        };
      case 'too_far':
        return {
          content:
            `offset ${offset} is too far into the file: reaching it would mean scanning more than ` +
            `${ctx.limits.maxReadBytes * SCAN_FACTOR} bytes. Use grep to find the part you need, or a smaller offset.`,
          isError: true,
        };
      case 'ok':
        break;
    }

    if (out.rows.length === 0) {
      if (out.totalLines === 0) return { content: '(empty file)' };
      return {
        content: `offset ${offset} is past the end of the file (${plural(out.totalLines ?? 0, 'line')})`,
        isError: true,
      };
    }
    const first = (out.rows[0] as Row).n;
    const last = (out.rows[out.rows.length - 1] as Row).n;
    const lines = out.rows.map((r) => `${r.n}\t${r.text}`);
    if (out.invalid) lines.push('(contains invalid UTF-8)');
    if (reduced) lines.push(`[limit was reduced to ${READ_MAX_LINES}]`);
    if (out.stoppedBy === 'eof') {
      lines.push(`[end of file: ${plural(out.totalLines ?? last, 'line')}]`);
    } else if (out.stoppedBy === 'scan') {
      lines.push(`[lines ${first}-${last} shown; scan limit reached: use offset=${last + 1}]`);
    } else if (out.stoppedBy === 'output') {
      lines.push(
        `[lines ${first}-${last} shown; output size limit reached: use offset=${last + 1}]`,
      );
    } else {
      lines.push(`[lines ${first}-${last} shown; more follow: use offset=${last + 1}]`);
    }
    return { content: lines.join('\n') };
  },
};
