// SPDX-License-Identifier: Apache-2.0
//
// A conservative reader of one shell command line, for the permission engine. It answers two questions: "which
// simple commands does this line run" (the SEGMENTS, split at the control operators outside quotes) and "does
// anything in it make that answer unreliable" (the `unsafe` reasons). The engine lets an allow rule speak only for
// a line whose `unsafe` list is empty and whose segments ALL match; anything the reader cannot be sure about is
// reported, never guessed at (a reader that mis-splits on the allowing side is a way past every rule).
//
// What it understands: single quotes (nothing is special inside), double quotes (`\` escapes only `$` `` ` `` `"`
// `\` and newline; `$(` and backticks still run), backslash outside quotes (and backslash-newline, which the shell
// deletes), the operators `;` `&&` `||` `|` `|&` `&` and newline, `>` `>>` `>|` `&>` `<>` redirections and
// here-documents / here-strings, `$(...)`, `$((...))`, backticks, `<(...)` and `>(...)`, `${...}`, `$'...'`.
//
// What it does NOT do, on purpose: expand anything (`$VAR`, globs, braces, `~`), recognise keywords (`if`,
// `for`, `case`), functions or aliases, or decide what a word means. A segment is text; whether text is a command
// the user allowed is the rule's business. Where the shell's grammar is richer than this reader (a nested quote in
// `${x:-"a"}`, `$'\''`, a here-document body, a `(` group) the reader REPORTS and the engine asks.
//
// Comments: a `#` that begins a word (after a blank, an operator or the start) comments out the rest of the LINE;
// a quote or a backslash in it is inert (a reader that paired a quote in a comment with one on the next line
// would see one segment where the shell runs two). `a#b` and `"a"#b` are words.
//
// No regular expression with backtracking runs over the command; the scan is linear, and a command longer than
// 64 KiB is not read at all (`malformed`).

import { escapeForDisplay } from '../terminal.js';

export type UnsafeReason =
  | 'command_substitution'
  | 'process_substitution'
  | 'heredoc'
  | 'redirect_write'
  | 'unbalanced_quote'
  | 'background'
  // reasons beyond the plan's six (the engine treats every reason alike: no allow rule applies)
  | 'ansi_c_quote'
  | 'expansion'
  | 'grouping'
  | 'hidden_char'
  | 'malformed';

/** The control operator in front of a segment ('' for the first one). */
export type Operator = '' | ';' | '&&' | '||' | '|' | '|&' | '&' | '\n';

export interface ParsedWord {
  /** The word as the shell would pass it: quotes and escapes removed, nothing expanded. */
  text: string;
  /** A quote or backslash was used in it. */
  quoted: boolean;
}

export interface ParsedRedirect {
  /** The operator as written: `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, `>&`, `<`, `<<`, `<<-`, `<<<`, `<&`. */
  op: string;
  /** The target word with quotes and escapes removed, nothing expanded (`>"a""b"` is `ab`). */
  text: string;
  /** A quote or backslash was used in it. */
  quoted: boolean;
  kind: 'write' | 'read' | 'dup_out' | 'dup_in';
}

export interface ParsedSegment {
  /** The segment as written, runs of blanks outside quotes collapsed, ends trimmed. What a command rule is matched against. */
  text: string;
  /** The control operator that came before this segment. */
  op: Operator;
  /** Its words, without redirections and their targets. */
  words: ParsedWord[];
  /** Its redirections with their targets, in order (absent on a segment the crude scan made up). */
  redirects?: ParsedRedirect[];
}

export interface ParsedCommand {
  segments: ParsedSegment[];
  unsafe: UnsafeReason[];
  /**
   * The whole command with runs of blanks (space, tab) OUTSIDE quotes collapsed to one space and the ends
   * trimmed; the command itself when it could not be read reliably. Two commands with the same `normalized` are
   * the same command to the shell.
   */
  normalized: string;
}

/**
 * Longest command line the reader reads (64 KiB). `decide` is synchronous and cannot be interrupted, so the work
 * done for one command is bounded by its size; a longer line is `malformed`, which the engine always asks about.
 */
export const MAX_COMMAND_CHARS = 65_536;
const MAX_SEGMENTS = 2000;

const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t';
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';

/** `$` `` ` `` `"` `\` are the characters a backslash escapes inside double quotes. */
const DQ_ESCAPABLE = new Set(['$', '`', '"', '\\']);
/** Characters that end an unquoted word. */
const WORD_END = new Set([' ', '\t', '\n', ';', '&', '|', '<', '>', '(', ')']);

function lone(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) return true;
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

function trimBlanks(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && isBlank(s[a])) a++;
  while (b > a && isBlank(s[b - 1])) b--;
  return s.slice(a, b);
}

/** A segment text is the raw text with collapsed blanks; this is the collapse for text built piecewise. */
class Builder {
  out = '';
  private pending = false;
  /** Whether `out` ends with a newline (kept as a flag: asking the growing string each time would be quadratic). */
  private endsNl = false;
  blank(): void {
    this.pending = true;
  }
  add(s: string): void {
    if (s === '') return;
    if (this.pending && this.out !== '' && !this.endsNl) this.out += ' ';
    this.pending = false;
    this.out += s;
    this.endsNl = s.charCodeAt(s.length - 1) === 10;
  }
  /** Adds text with no blank collapsing before it (an operator that must stay glued). */
  addNoSpace(s: string): void {
    this.pending = false;
    this.out += s;
    if (s !== '') this.endsNl = s.charCodeAt(s.length - 1) === 10;
  }
}

export function parseCommand(cmd: string): ParsedCommand {
  const unsafe = new Set<UnsafeReason>();
  const finish = (segments: ParsedSegment[], normalized: string): ParsedCommand => ({
    segments,
    unsafe: [...unsafe],
    normalized,
  });
  if (typeof cmd !== 'string' || cmd.length > MAX_COMMAND_CHARS || lone(cmd)) {
    unsafe.add('malformed');
    return finish([], typeof cmd === 'string' ? cmd : '');
  }
  if (escapeForDisplay(cmd).hazards > 0) unsafe.add('hidden_char');

  const n = cmd.length;
  let i = 0;
  const segments: ParsedSegment[] = [];
  let words: ParsedWord[] = [];
  let redirects: ParsedRedirect[] = [];
  let seg = new Builder();
  const whole = new Builder();
  let op: Operator = '';
  let lastWordEnd = -1;
  let broken = false;

  const endSegment = (next: Operator): void => {
    const text = trimBlanks(seg.out);
    if (text !== '') {
      if (segments.length >= MAX_SEGMENTS) {
        unsafe.add('malformed');
        broken = true;
      } else segments.push({ text, op, words, redirects });
    }
    seg = new Builder();
    words = [];
    redirects = [];
    op = next;
  };

  /**
   * Reads one word starting at `i` (which is not a blank or an operator character). Returns its text and the
   * raw source text. Reports what it sees through `unsafe`.
   */
  const readWord = (): { text: string; raw: string; quoted: boolean } => {
    let text = '';
    let raw = '';
    let quoted = false;
    while (i < n) {
      const c = cmd[i] as string;
      if (WORD_END.has(c)) break;
      if (c === '\\') {
        const nx = cmd[i + 1];
        if (nx === undefined) {
          unsafe.add('unbalanced_quote');
          raw += c;
          text += c;
          i++;
        } else if (nx === '\n') {
          i += 2; // a line continuation is deleted before anything else is read
        } else {
          text += nx;
          raw += c + nx;
          quoted = true;
          i += 2;
        }
        continue;
      }
      if (c === "'") {
        const end = cmd.indexOf("'", i + 1);
        quoted = true;
        if (end < 0) {
          unsafe.add('unbalanced_quote');
          raw += cmd.slice(i);
          text += cmd.slice(i + 1);
          i = n;
        } else {
          raw += cmd.slice(i, end + 1);
          text += cmd.slice(i + 1, end);
          i = end + 1;
        }
        continue;
      }
      if (c === '"') {
        quoted = true;
        raw += c;
        i++;
        let closed = false;
        while (i < n) {
          const d = cmd[i] as string;
          if (d === '"') {
            raw += d;
            i++;
            closed = true;
            break;
          }
          if (d === '\\') {
            const nx = cmd[i + 1];
            if (nx === undefined) {
              i++;
              break;
            }
            if (nx === '\n') {
              i += 2;
            } else if (DQ_ESCAPABLE.has(nx)) {
              raw += d + nx;
              text += nx;
              i += 2;
            } else {
              raw += d;
              text += d;
              i++;
            }
            continue;
          }
          if (d === '`') {
            unsafe.add('command_substitution');
          } else if (d === '$') {
            const nx = cmd[i + 1];
            if (nx === '(') unsafe.add('command_substitution');
            else if (nx === '{') {
              const taken = braceExpansion(i);
              raw += taken;
              text += taken;
              i += taken.length;
              continue;
            }
          }
          raw += d;
          text += d;
          i++;
        }
        if (!closed) unsafe.add('unbalanced_quote');
        continue;
      }
      if (c === '`') {
        unsafe.add('command_substitution');
      } else if (c === '$') {
        const nx = cmd[i + 1];
        if (nx === '(') unsafe.add('command_substitution');
        else if (nx === "'" || nx === '"') {
          // $'...' has its own escapes (\' does not end it), $"..." is a locale lookup: not read here
          unsafe.add('ansi_c_quote');
        } else if (nx === '{') {
          const taken = braceExpansion(i);
          raw += taken;
          text += taken;
          i += taken.length;
          continue;
        }
      }
      raw += c;
      text += c;
      i++;
    }
    return { text, raw, quoted };
  };

  /** `${...}` starting at `at`: returns its source text; reports it when it is anything but a plain name form. */
  const braceExpansion = (at: number): string => {
    const end = cmd.indexOf('}', at + 2);
    if (end < 0) {
      unsafe.add('expansion');
      unsafe.add('unbalanced_quote');
      return cmd.slice(at, at + 2);
    }
    const body = cmd.slice(at + 2, end);
    for (const ch of body) {
      if (ch === "'" || ch === '"' || ch === '\\' || ch === '`' || ch === '$' || ch === '(') {
        unsafe.add('expansion');
        break;
      }
    }
    return cmd.slice(at, end + 1);
  };

  /** Skips blanks (and line continuations) at `i`; returns whether a word can start there. */
  const skipBlanks = (): boolean => {
    while (i < n) {
      if (isBlank(cmd[i])) i++;
      else if (cmd[i] === '\\' && cmd[i + 1] === '\n') i += 2;
      else break;
    }
    return i < n && !WORD_END.has(cmd[i] as string);
  };

  const takeWord = (): void => {
    const w = readWord();
    words.push({ text: w.text, quoted: w.quoted });
    seg.add(w.raw);
    whole.add(w.raw);
    lastWordEnd = i;
  };

  type RedirectKind = 'write' | 'read' | 'dup_out' | 'dup_in';

  /**
   * A redirection operator of `opText.length` characters starts at `opStart`; consumes it and its target word.
   * A write to anything but /dev/null (and a `>&file`) is reported; a descriptor copy (`2>&1`, `>&2`, `<&0`, `>&-`)
   * is not.
   */
  const redirect = (
    opStart: number,
    opText: string,
    kind: RedirectKind,
    ioNumber: boolean,
  ): void => {
    // an IO number glued to the operator (`2>`) belongs to the redirection, not to the words
    const last = words[words.length - 1];
    if (ioNumber && last !== undefined && !last.quoted && lastWordEnd === opStart) {
      let digits = last.text !== '';
      for (const ch of last.text) if (!isDigit(ch)) digits = false;
      if (digits) words.pop();
    }
    i = opStart + opText.length;
    seg.add(opText);
    whole.add(opText);
    const before = i;
    const can = skipBlanks();
    if (i < n && cmd[i] === '#') {
      // `> #x`: whether the shell calls this a comment or a file name depends on the shell; not guessed at
      unsafe.add('malformed');
    }
    if (!can) {
      if (kind === 'write' || kind === 'dup_out') unsafe.add('redirect_write');
      return;
    }
    const glue = i > before ? ' ' : '';
    const w = readWord();
    seg.addNoSpace(glue + w.raw);
    whole.addNoSpace(glue + w.raw);
    redirects.push({ op: opText, text: w.text, quoted: w.quoted, kind });
    if (kind === 'write') {
      if (!(w.text === '/dev/null' && !w.raw.includes('$') && !w.raw.includes('`'))) {
        unsafe.add('redirect_write');
      }
    } else if (kind === 'dup_out') {
      const benign = w.text === '-' || (w.text !== '' && [...w.text].every((ch) => isDigit(ch)));
      if (!benign) unsafe.add('redirect_write');
    }
  };

  while (i < n && !broken) {
    const c = cmd[i] as string;
    if (isBlank(c)) {
      seg.blank();
      whole.blank();
      i++;
      continue;
    }
    if (c === '\\' && cmd[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (c === '\n') {
      endSegment('\n');
      whole.addNoSpace('\n');
      i++;
      continue;
    }
    if (c === ';') {
      endSegment(';');
      whole.add(';');
      i++;
      continue;
    }
    if (c === '&') {
      const nx = cmd[i + 1];
      if (nx === '&') {
        endSegment('&&');
        whole.add('&&');
        i += 2;
      } else if (nx === '>') {
        redirect(i, cmd[i + 2] === '>' ? '&>>' : '&>', 'write', false);
      } else {
        unsafe.add('background');
        endSegment('&');
        whole.add('&');
        i++;
      }
      continue;
    }
    if (c === '|') {
      const nx = cmd[i + 1];
      const t: Operator = nx === '|' ? '||' : nx === '&' ? '|&' : '|';
      endSegment(t);
      whole.add(t);
      i += t.length;
      continue;
    }
    if (c === '>') {
      const nx = cmd[i + 1];
      if (nx === '(') {
        unsafe.add('process_substitution');
        seg.add('>(');
        whole.add('>(');
        i += 2;
      } else if (nx === '&') {
        redirect(i, '>&', 'dup_out', true);
      } else {
        redirect(i, nx === '>' ? '>>' : nx === '|' ? '>|' : '>', 'write', true);
      }
      continue;
    }
    if (c === '<') {
      const nx = cmd[i + 1];
      if (nx === '(') {
        unsafe.add('process_substitution');
        seg.add('<(');
        whole.add('<(');
        i += 2;
      } else if (nx === '<') {
        unsafe.add('heredoc');
        // `<<`, `<<-` and `<<<`: the delimiter (or string) is read as a word; a body is read as commands
        const nx2 = cmd[i + 2];
        redirect(i, nx2 === '-' || nx2 === '<' ? '<<' + nx2 : '<<', 'read', true);
      } else if (nx === '>') {
        redirect(i, '<>', 'write', true);
      } else if (nx === '&') {
        redirect(i, '<&', 'dup_in', true);
      } else {
        redirect(i, '<', 'read', true);
      }
      continue;
    }
    if (c === '(' || c === ')') {
      unsafe.add('grouping');
      seg.add(c);
      whole.add(c);
      i++;
      continue;
    }
    if (c === '#') {
      // a word that STARTS with # is a comment up to the next newline: nothing in it counts (a quote in it opens
      // nothing, a backslash before the newline continues nothing)
      const end = cmd.indexOf('\n', i);
      i = end < 0 ? n : end;
      continue;
    }
    takeWord();
  }
  endSegment('');

  if (unsafe.has('unbalanced_quote') || unsafe.has('malformed')) {
    return finish(segments, cmd);
  }
  let normalized = trimBlanks(whole.out);
  let cut = normalized.length;
  while (cut > 0 && normalized.charCodeAt(cut - 1) === 10) cut--;
  normalized = normalized.slice(0, cut);
  return finish(segments, normalized);
}

/** The plan's interface: the segments and the reasons the split cannot be trusted. */
export function splitCommand(cmd: string): { segments: string[]; unsafe: UnsafeReason[] } {
  const p = parseCommand(cmd);
  return { segments: p.segments.map((s) => s.text), unsafe: p.unsafe };
}

/** Same command, blanks collapsed outside quotes: what the "always allow" memory compares. */
export function normalizeCommand(cmd: string): string {
  return parseCommand(cmd).normalized;
}

/** Collapses blank runs in a RULE pattern (not a shell command: quotes mean nothing there). */
export function collapseBlanks(s: string): string {
  let out = '';
  let pending = false;
  for (const ch of s) {
    if (ch === ' ' || ch === '\t') pending = true;
    else {
      if (pending && out !== '') out += ' ';
      pending = false;
      out += ch;
    }
  }
  return out;
}
