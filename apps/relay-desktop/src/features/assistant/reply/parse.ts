// SPDX-License-Identifier: Apache-2.0
import { createDisplay, type Redactor } from '@frapto/agent-core/browser';
import { checkProposal, type Proposal } from './proposal';

export type { Proposal, ProposalReject } from './proposal';

/**
 * What the panel draws: text and code, as text. Never markup, links or images. A code block that
 * holds a proposal carries its id; a rejected one is empty (its body is not kept anywhere).
 */
export type Block =
  { kind: 'text'; text: string } | { kind: 'code'; lang: string; text: string; proposal?: string };

export interface ParsedReply {
  blocks: Block[];
  proposals: Proposal[];
  /** Hidden or control characters (ANSI, OSC, bidi, zero-width ...) found in the raw reply. */
  hazards: number;
  /** The reply was longer than the limit and was cut. */
  truncated: boolean;
}

export const MAX_REPLY_CHARS = 16 * 1024;
export const MAX_PROPOSALS = 3;
/** Work on at most this much raw text; the part that sanitising can remove must not cost unbounded time. */
const MAX_RAW_CHARS = MAX_REPLY_CHARS * 4;
/** Dropped from the end of a pre-cut reply: a secret split by the cut must not be left half visible. */
const CUT_GUARD = 1024;

const OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LANG = /^[A-Za-z0-9_+#.-]{1,20}$/;
const EMPTY: ParsedReply = { blocks: [], proposals: [], hazards: 0, truncated: false };

/** Cuts at `max` UTF-16 units, never between the halves of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const c = text.charCodeAt(max - 1);
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

function langOf(info: string): string {
  const first = info.trim().split(/\s+/, 1)[0] ?? '';
  return LANG.test(first) ? first.toLowerCase() : '';
}

/**
 * Model output is untrusted. This is pure: it sanitises and masks the text first (the one display
 * path of agent-core: control, ANSI, OSC and bidi characters out, secrets masked), cuts it, splits
 * it into text and code blocks, and checks every ```toml block as a proposal. It reads nothing and
 * writes nothing.
 */
export function parseReply(raw: string, redact: Redactor): ParsedReply {
  if (typeof raw !== 'string' || raw === '') return { ...EMPTY };
  const preCut = raw.length > MAX_RAW_CHARS;
  // CRLF is an ordinary line end. U+2028, U+2029 and U+0085 are line breaks too (they are hazards, and
  // would be deleted and glue the words around them), so they become a line feed after they were counted.
  const input = (preCut ? cut(raw, MAX_RAW_CHARS) : raw).replace(/\r\n/g, '\n');
  const display = createDisplay(redact);
  const hazards = display.approval(input).hazards;
  let shown = display.render(input.replace(/[\u2028\u2029\u0085]/g, '\n'));
  if (preCut) shown = cut(shown, Math.max(0, shown.length - CUT_GUARD));
  const truncated = preCut || shown.length > MAX_REPLY_CHARS;
  shown = cut(shown, MAX_REPLY_CHARS);

  const blocks: Block[] = [];
  const proposals: Proposal[] = [];
  let text: string[] = [];
  const flushText = (): void => {
    const body = text
      .join('\n')
      .replace(/^(?:[ \t]*\n)+/, '')
      .replace(/(?:\n[ \t]*)+$/, '');
    text = [];
    if (body.trim() !== '') blocks.push({ kind: 'text', text: body });
  };

  const lines = shown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i] as string);
    // A backtick fence's info string cannot hold a backtick (CommonMark): that line is text.
    if (open === null || (open[1]!.startsWith('`') && (open[2] as string).includes('`'))) {
      text.push(lines[i] as string);
      continue;
    }
    flushText();
    const fence = open[1] as string;
    const ch = fence[0] as string;
    const lang = langOf(open[2] as string);
    const body: string[] = [];
    let closed = false;
    for (i++; i < lines.length; i++) {
      const line = lines[i] as string;
      const t = line.trim();
      if (/^ {0,3}\S/.test(line) && t.length >= fence.length && [...t].every((c) => c === ch)) {
        closed = true;
        break;
      }
      body.push(line);
    }
    const code = body.join('\n');
    if (lang === 'toml' && closed && proposals.length < MAX_PROPOSALS) {
      const id = `p${proposals.length + 1}`;
      const verdict = checkProposal(code);
      proposals.push({ id, toml: verdict.ok ? code : '', verdict });
      blocks.push({ kind: 'code', lang, text: verdict.ok ? code : '', proposal: id });
    } else {
      blocks.push({ kind: 'code', lang, text: code });
    }
  }
  flushText();
  return { blocks, proposals, hazards, truncated };
}
