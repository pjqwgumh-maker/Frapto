// SPDX-License-Identifier: Apache-2.0
//
// The small part of Markdown the ledger shows (D18): paragraphs, bullet lists, fenced code blocks and inline
// code. Nothing else is recognised, on purpose. Links, images, HTML, tables, headings, emphasis and numbered
// lists stay exactly as typed, as text: the model is not trusted with markup, and a rendered link is
// something a person could click. The result is plain data (no HTML, no URLs), which the components turn
// into text nodes.
//
// It is meant to be run on every update of a streamed answer, so it is linear in the length of the text
// (the inline scan finds a span's partner from a table built in one pass, not by searching ahead), and every
// block carries its own source (`raw`) so the screen can leave unchanged blocks alone.

export type Inline = { kind: 'text'; text: string } | { kind: 'code'; text: string };

interface Base {
  /** Position in the answer. Distinct within one parse. */
  key: string;
  /** The source of this block. Equal `raw` at the same position means nothing to redo. */
  raw: string;
}
export type Block =
  | (Base & { kind: 'paragraph'; inline: Inline[] })
  // A list is cut into lists of at most LIST_CHUNK items; `continued` marks one that follows another.
  | (Base & { kind: 'list'; items: Inline[][]; continued: boolean })
  // `open`: the text ended before the closing fence (an answer still streaming). Shown as code so far.
  | (Base & { kind: 'code'; text: string; open: boolean });

/** `Omit` that keeps each member of a union apart. */
type DistributiveOmit<T, K extends string> = T extends unknown ? Omit<T, K> : never;

/** A very long list would be one block that changes with every streamed item; chunks keep the rest still. */
export const LIST_CHUNK = 100;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const BULLET = /^ {0,3}[-*+][ \t]+(\S.*)$/;

/** Inline code: a run of backticks and the next run of the same length. An unpaired run is text. */
function parseInline(src: string): Inline[] {
  if (!src.includes('`')) return [{ kind: 'text', text: src }];
  const runs: { at: number; len: number }[] = [];
  for (let i = 0; i < src.length;) {
    if (src.charCodeAt(i) !== 96) {
      i++;
      continue;
    }
    let j = i;
    while (j < src.length && src.charCodeAt(j) === 96) j++;
    runs.push({ at: i, len: j - i });
    i = j;
  }
  // partner[k]: the next run after k with the same length (one backwards pass, so no scanning ahead).
  const partner = new Array<number>(runs.length).fill(-1);
  const latest = new Map<number, number>();
  for (let k = runs.length - 1; k >= 0; k--) {
    partner[k] = latest.get(runs[k]!.len) ?? -1;
    latest.set(runs[k]!.len, k);
  }
  const out: Inline[] = [];
  let textFrom = 0;
  for (let k = 0; k < runs.length;) {
    const p = partner[k]!;
    if (p < 0) {
      k++;
      continue;
    }
    const open = runs[k]!;
    const close = runs[p]!;
    if (open.at > textFrom) out.push({ kind: 'text', text: src.slice(textFrom, open.at) });
    let body = src.slice(open.at + open.len, close.at).replace(/\n/g, ' ');
    if (body.length > 2 && body.startsWith(' ') && body.endsWith(' ') && body.trim() !== '')
      body = body.slice(1, -1);
    out.push({ kind: 'code', text: body });
    textFrom = close.at + close.len;
    k = p + 1;
  }
  if (textFrom < src.length) out.push({ kind: 'text', text: src.slice(textFrom) });
  return out;
}

export function parseMini(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  const push = (b: DistributiveOmit<Block, 'key'>) =>
    blocks.push({ ...b, key: String(blocks.length) } as Block);

  let para: string[] = [];
  let items: string[] = [];

  const flushPara = () => {
    if (para.length === 0) return;
    const raw = para.join('\n');
    para = [];
    push({ kind: 'paragraph', raw, inline: parseInline(raw) });
  };
  const flushList = () => {
    for (let at = 0; at < items.length; at += LIST_CHUNK) {
      const chunk = items.slice(at, at + LIST_CHUNK);
      push({
        kind: 'list',
        raw: chunk.join('\n'),
        items: chunk.map((l) => parseInline(l)),
        continued: at > 0,
      });
    }
    items = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1]![0] === '`' && open[2]!.includes('`'))) {
      flushPara();
      flushList();
      const mark = open[1]!;
      const body: string[] = [];
      let closed = false;
      for (i++; i < lines.length; i++) {
        const c = FENCE_CLOSE.exec(lines[i]!);
        if (c && c[1]![0] === mark[0] && c[1]!.length >= mark.length) {
          closed = true;
          break;
        }
        body.push(lines[i]!);
      }
      const code = body.join('\n');
      push({ kind: 'code', raw: code, text: code, open: !closed });
      continue;
    }
    if (line.trim() === '') {
      flushPara();
      flushList();
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      flushPara();
      items.push(bullet[1]!.trimEnd());
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}
