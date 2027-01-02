// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { parseMini, type Block, type Inline } from './miniMarkdown';

const text = (s: string): Inline => ({ kind: 'text', text: s });
const code = (s: string): Inline => ({ kind: 'code', text: s });

/** The shape of the result without the bookkeeping field `key`. */
function shape(blocks: Block[]) {
  return blocks.map((b) => {
    const rest: Record<string, unknown> = { ...b };
    delete rest['key'];
    delete rest['raw'];
    return rest;
  });
}

describe('parseMini', () => {
  it('parseMini renders links, images and html as plain text', () => {
    const src = [
      'See [the docs](http://evil.example/x) and ![pic](http://evil.example/a.png).',
      '<img src=x onerror=alert(1)> <script>alert(2)</script> <http://auto.example>',
      '<a href="javascript:alert(3)">click</a>',
    ].join('\n');
    const blocks = parseMini(src);
    expect(blocks).toHaveLength(1);
    const b = blocks[0]!;
    expect(b.kind).toBe('paragraph');
    // One plain text run holding every character as written: nothing was turned into a link or an element.
    expect(b.kind === 'paragraph' && b.inline).toEqual([text(src)]);
  });

  it('headings, emphasis, tables and numbered lists stay as typed', () => {
    const src = '# Title\n**bold** and _em_\n| a | b |\n|---|---|\n1. one\n2. two';
    expect(shape(parseMini(src))).toEqual([{ kind: 'paragraph', inline: [text(src)] }]);
  });

  it('paragraphs are separated by blank lines, and a single newline stays inside the paragraph', () => {
    expect(shape(parseMini('one\ntwo\n\n\nthree'))).toEqual([
      { kind: 'paragraph', inline: [text('one\ntwo')] },
      { kind: 'paragraph', inline: [text('three')] },
    ]);
  });

  it('bullet lines make one list; a blank line or other text ends it', () => {
    expect(shape(parseMini('- a\n* b\n+ c\n\nafter'))).toEqual([
      { kind: 'list', items: [[text('a')], [text('b')], [text('c')]], continued: false },
      { kind: 'paragraph', inline: [text('after')] },
    ]);
    expect(shape(parseMini('intro\n- a\n- b\noutro'))).toEqual([
      { kind: 'paragraph', inline: [text('intro')] },
      { kind: 'list', items: [[text('a')], [text('b')]], continued: false },
      { kind: 'paragraph', inline: [text('outro')] },
    ]);
  });

  it('a star that opens emphasis or a dash with no space is not a bullet', () => {
    expect(shape(parseMini('**bold** start\n-not a bullet'))).toEqual([
      { kind: 'paragraph', inline: [text('**bold** start\n-not a bullet')] },
    ]);
  });

  it('a long list is cut into lists of at most 100 items, so one streamed item does not redo them all', () => {
    const src = Array.from({ length: 250 }, (_, i) => `- item ${i}`).join('\n');
    const blocks = parseMini(src);
    const lists = blocks.filter((b) => b.kind === 'list');
    expect(lists.map((b) => (b.kind === 'list' ? b.items.length : 0))).toEqual([100, 100, 50]);
    expect(lists.map((b) => b.kind === 'list' && b.continued)).toEqual([false, true, true]);
    // The first two chunks are unchanged (same source) when more items arrive after them.
    const more = parseMini(src + '\n- item 250');
    expect(more[0]!.raw).toBe(blocks[0]!.raw);
    expect(more[1]!.raw).toBe(blocks[1]!.raw);
    expect(more[2]!.raw).not.toBe(blocks[2]!.raw);
  });

  it('inline code is taken from backticks of the same length, and only there', () => {
    const [p] = parseMini('run `npm test` now, or ``a ` b`` later');
    expect(p!.kind === 'paragraph' && p!.inline).toEqual([
      text('run '),
      code('npm test'),
      text(' now, or '),
      code('a ` b'),
      text(' later'),
    ]);
  });

  it('a backtick with no partner is text (a stream may end in the middle of a span)', () => {
    const [p] = parseMini('open `span and ``` three');
    expect(p!.kind === 'paragraph' && p!.inline).toEqual([text('open `span and ``` three')]);
  });

  it('inline code is not parsed further', () => {
    const [p] = parseMini('`[x](http://a.example) <b>`');
    expect(p!.kind === 'paragraph' && p!.inline).toEqual([code('[x](http://a.example) <b>')]);
  });

  it('fenced code keeps its text verbatim and is not highlighted', () => {
    const body = [
      '  const a = "<b>x</b>"; // [l](http://x.example)',
      '',
      '\tindent\ttab',
      '**no**',
    ];
    const src = ['```ts', ...body, '```', 'after'].join('\n');
    const blocks = parseMini(src);
    expect(shape(blocks)).toEqual([
      { kind: 'code', text: body.join('\n'), open: false },
      { kind: 'paragraph', inline: [text('after')] },
    ]);
  });

  it('the text after the opening fence (the language) is not kept anywhere', () => {
    const [b] = parseMini('```<img src=x onerror=alert(1)>\nx\n```');
    expect(JSON.stringify(b)).not.toContain('onerror');
    expect(b).toMatchObject({ kind: 'code', text: 'x' });
  });

  it('an unterminated fence at the end of a stream renders as code so far', () => {
    const blocks = parseMini('Here:\n```python\nprint(1)\nprint(');
    expect(shape(blocks)).toEqual([
      { kind: 'paragraph', inline: [text('Here:')] },
      { kind: 'code', text: 'print(1)\nprint(', open: true },
    ]);
    // A fence with nothing after it yet is an open, empty block.
    expect(shape(parseMini('```'))).toEqual([{ kind: 'code', text: '', open: true }]);
  });

  it('a fence is closed by one at least as long, of the same character', () => {
    const src = '````\n```\ninner\n```\n~~~~\n````\nout';
    expect(shape(parseMini(src))).toEqual([
      { kind: 'code', text: '```\ninner\n```\n~~~~', open: false },
      { kind: 'paragraph', inline: [text('out')] },
    ]);
    expect(shape(parseMini('~~~\na\n```\n~~~'))).toEqual([
      { kind: 'code', text: 'a\n```', open: false },
    ]);
  });

  it('a backtick fence cannot have a backtick in its info text (that is inline code)', () => {
    const [b] = parseMini('```not a fence``` but code');
    expect(b!.kind).toBe('paragraph');
  });

  it('CRLF and lone CR are line breaks', () => {
    expect(shape(parseMini('a\r\nb\r\rc'))).toEqual([
      { kind: 'paragraph', inline: [text('a\nb')] },
      { kind: 'paragraph', inline: [text('c')] },
    ]);
  });

  it('empty and blank input make no blocks', () => {
    expect(parseMini('')).toEqual([]);
    expect(parseMini('  \n\n \t\n')).toEqual([]);
  });

  it('blocks that did not change have the same source when text is appended (so a stream re-renders only the last)', () => {
    const a = parseMini('first\n\nsecond par');
    const b = parseMini('first\n\nsecond paragraph grows\n\nthird');
    expect(b[0]!.raw).toBe(a[0]!.raw);
    expect(b[1]!.raw).not.toBe(a[1]!.raw);
    expect(new Set(b.map((x) => x.key)).size).toBe(b.length);
  });

  it('every block has a distinct key even when two blocks are equal', () => {
    const blocks = parseMini('same\n\nsame\n\nsame');
    expect(new Set(blocks.map((b) => b.key)).size).toBe(3);
  });

  it('is linear on hostile input: many unmatched runs of growing length, one huge line, many blocks', () => {
    // Runs of 1, 2, 3 ... backticks, none of which has a partner: a scan-ahead per run would be quadratic.
    let s = '';
    for (let n = 1; s.length < 200_000; n++) s += '`'.repeat(n) + ' ';
    const t0 = blocksOf(s);
    expect(t0).toBe(1);
    expect(blocksOf('a'.repeat(262_144))).toBe(1);
    expect(blocksOf('x\n\n'.repeat(60_000))).toBe(60_000);
  });
});

function blocksOf(s: string): number {
  return parseMini(s).length;
}
