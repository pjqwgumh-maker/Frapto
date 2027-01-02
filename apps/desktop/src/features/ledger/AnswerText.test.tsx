// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '../../i18n';
import { AnswerText, BlockView } from './AnswerText';
import { parseMini, type Block } from './miniMarkdown';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('AnswerText', () => {
  it('shows paragraphs, bullets, code blocks and inline code as text elements', () => {
    const { container } = render(
      <AnswerText text={'Intro with `code` here.\n\n- one\n- two\n\n```\nlet a = 1;\n```'} />,
    );
    expect(container.querySelectorAll('p')).toHaveLength(1);
    expect(container.querySelector('p code')!.textContent).toBe('code');
    expect([...container.querySelectorAll('li')].map((l) => l.textContent)).toEqual(['one', 'two']);
    expect(container.querySelector('pre')!.textContent).toBe('let a = 1;');
  });

  it('never creates a link, an image, a script or any element the model wrote', () => {
    const src = [
      '[click](http://evil.example) ![x](http://evil.example/a.png)',
      '<img src=x onerror=alert(1)><script>alert(2)</script><a href="javascript:alert(3)">y</a>',
      '<iframe src="http://evil.example"></iframe> <http://auto.example> http://bare.example',
      '```html',
      '<a href="http://evil.example">x</a><img src=x onerror=alert(4)>',
      '```',
      '- <b onclick=alert(5)>bold</b> [l](http://evil.example)',
    ].join('\n');
    const { container } = render(<AnswerText text={src} />);
    for (const tag of ['a', 'img', 'script', 'iframe', 'b', 'object', 'embed', 'form', 'button'])
      expect(container.querySelectorAll(tag), tag).toHaveLength(0);
    for (const el of container.querySelectorAll('*')) {
      expect(['P', 'UL', 'LI', 'PRE', 'CODE']).toContain(el.tagName);
      for (const a of el.getAttributeNames())
        expect(a, `${el.tagName} ${a}`).toMatch(/^(class|tabindex|role|aria-label|data-[a-z-]+)$/);
    }
    // The characters are all there, as text.
    expect(container.textContent).toContain('[click](http://evil.example)');
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(container.textContent).toContain('<a href="http://evil.example">x</a>');
    expect(container.innerHTML).not.toMatch(/<(a|img|script|iframe)[ >]/);
  });

  it('fenced code keeps its text verbatim and is not highlighted', () => {
    const body = '  if (a < b && c > d) {\n\treturn "x";\n}\n\n// [not](a-link) **not bold**';
    const { container } = render(<AnswerText text={'```js\n' + body + '\n```'} />);
    const code = container.querySelector('pre code')!;
    expect(code.textContent).toBe(body);
    // One text node: no span of any colour scheme.
    expect(code.children).toHaveLength(0);
    expect(code.childNodes).toHaveLength(1);
  });

  it('an unterminated fence at the end of a stream renders as code so far', () => {
    const { container, rerender } = render(<AnswerText text={'Look:\n```py\nprint(1)\nprint('} />);
    expect(container.querySelector('pre code')!.textContent).toBe('print(1)\nprint(');
    expect(container.querySelector('pre')!.getAttribute('data-open')).toBe('true');
    rerender(<AnswerText text={'Look:\n```py\nprint(1)\nprint(2)\n```\nDone.'} />);
    expect(container.querySelector('pre code')!.textContent).toBe('print(1)\nprint(2)');
    expect(container.querySelector('pre')!.getAttribute('data-open')).toBeNull();
    expect(container.querySelectorAll('p')).toHaveLength(2);
  });

  it('a code block can be scrolled from the keyboard and has a name', () => {
    render(<AnswerText text={'```\n' + 'x'.repeat(500) + '\n```'} />);
    const block = screen.getByRole('group', { name: 'Code' });
    expect(block.tagName).toBe('PRE');
    expect(block.getAttribute('tabindex')).toBe('0');
  });

  it('the name of a code block follows the language', async () => {
    await i18n.changeLanguage('ja');
    render(<AnswerText text={'```\nx\n```'} />);
    expect(screen.getByRole('group', { name: 'コード' })).toBeTruthy();
  });

  it('cleans the text itself: escape sequences, control characters and bidi overrides never reach the page', () => {
    const src =
      'a\u001b[31mred\u001b[0m \u202Eevil\u2066x\u2069 \u0007bell \u200bz\n```\n\u001b]0;title\u0007code\u202E\n```';
    const { container } = render(<AnswerText text={src} />);
    const shown = container.textContent ?? '';
    expect(shown).not.toMatch(/[\u001b\u0007\u202a-\u202e\u2066-\u2069\u200b\u009b]/);
    expect(shown).toContain('ared');
    expect(shown).toContain('code');
  });

  it('masks a secret-like string even if it was not masked before', () => {
    const { container } = render(
      <AnswerText text="key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 end" />,
    );
    expect(container.textContent).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(container.textContent).toContain('[redacted]');
  });

  it('a very long unbroken string and a huge answer render without throwing', () => {
    const long = 'A'.repeat(262_144);
    const { container } = render(<AnswerText text={long} />);
    expect(container.textContent).toHaveLength(262_144);
    const many = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n\n');
    const r2 = render(<AnswerText text={many} />);
    expect(r2.container.querySelectorAll('p')).toHaveLength(5000);
  });

  it('a block whose source did not change is not rendered again when the parse is redone', () => {
    // Rendering a paragraph reads its `inline`; the comparison before it does not. Count the reads.
    let reads = 0;
    const watched = (b: Block): Block =>
      Object.defineProperty({ ...b }, 'inline', {
        enumerable: true,
        get() {
          reads++;
          return (b as Extract<Block, { kind: 'paragraph' }>).inline;
        },
      });
    const first = parseMini('same paragraph\n\nnext')[0]!;
    const again = parseMini('same paragraph\n\nnext and more')[0]!; // a new object, the same source
    const other = parseMini('different paragraph')[0]!;
    expect(again).not.toBe(first);
    const { rerender } = render(<BlockView block={watched(first)} codeLabel="Code" />);
    expect(reads).toBe(1);
    rerender(<BlockView block={watched(again)} codeLabel="Code" />);
    expect(reads).toBe(1);
    rerender(<BlockView block={watched({ ...other, key: first.key })} codeLabel="Code" />);
    expect(reads).toBe(2);
  });

  it('empty text shows nothing', () => {
    const { container } = render(<AnswerText text="" />);
    expect(container.innerHTML).toBe('');
  });
});
