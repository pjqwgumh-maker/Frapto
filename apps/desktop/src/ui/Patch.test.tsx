// SPDX-License-Identifier: Apache-2.0
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Patch, type PatchLabels, type PatchLine } from './Patch';

const labels: PatchLabels = {
  region: 'Changes to README.md',
  add: 'Added',
  del: 'Removed',
  ctx: 'Unchanged',
  meta: 'Position',
  added: (n) => `${n} added`,
  removed: (n) => `${n} removed`,
};

const lines: PatchLine[] = [
  { kind: 'meta', text: '@@ -1,3 +1,3 @@' },
  { kind: 'ctx', text: '# Title' },
  { kind: 'del', text: 'Teh quick fox' },
  { kind: 'add', text: 'The quick fox' },
];

const rows = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>('.fd-patch__row')];

describe('Patch', () => {
  it('totals: the legend counts the whole diff when only its first lines are drawn', () => {
    render(<Patch lines={lines.slice(0, 2)} labels={labels} totals={{ added: 40, removed: 7 }} />);
    expect(screen.getByText('40 added')).toBeInTheDocument();
    expect(screen.getByText('7 removed')).toBeInTheDocument();
  });

  it('totals that are not counts are ignored, and the drawn lines are counted instead', () => {
    render(
      <Patch lines={lines} labels={labels} totals={{ added: -1, removed: Number.NaN } as never} />,
    );
    expect(screen.getByText('1 added')).toBeInTheDocument();
    expect(screen.getByText('1 removed')).toBeInTheDocument();
  });

  it('an added line says Added and a removed line says Removed, in words a screen reader reads', () => {
    const { container } = render(<Patch lines={lines} labels={labels} />);
    const [meta, ctx, del, add] = rows(container);
    expect(within(add!).getByText('Added')).toBeInTheDocument();
    expect(within(del!).getByText('Removed')).toBeInTheDocument();
    expect(within(ctx!).getByText('Unchanged')).toBeInTheDocument();
    expect(within(meta!).getByText('Position')).toBeInTheDocument();
    // The word comes before the text, so a reader says "Added, The quick fox".
    expect(add!.textContent).toMatch(/^.*Added.*The quick fox$/);
  });

  it('starts an added line with the full-width plus and a removed one with the minus', () => {
    const { container } = render(<Patch lines={lines} labels={labels} />);
    const sign = (row: HTMLElement) => row.querySelector('.fd-patch__sign')!.textContent;
    const [, , del, add] = rows(container);
    expect(sign(add!)).toBe('＋');
    expect(sign(del!)).toBe('－');
    expect(sign(add!)).not.toBe(sign(del!));
    // The glyph is for the eye; the word is for the ear: the glyph is not read out.
    expect(add!.querySelector('.fd-patch__sign')!.getAttribute('aria-hidden')).toBe('true');
    expect(add!.querySelector('.fd-patch__word')!.classList.contains('fr-sr')).toBe(true);
  });

  it('says in words, on screen, how many lines were added and removed', () => {
    const { container } = render(<Patch lines={lines} labels={labels} />);
    const sum = container.querySelector('.fd-patch__sum')!;
    expect(sum.textContent).toContain('＋');
    expect(sum.textContent).toContain('1 added');
    expect(sum.textContent).toContain('－');
    expect(sum.textContent).toContain('1 removed');
    expect(sum.closest('.fr-sr')).toBeNull();
  });

  it('an untouched file shows no counts', () => {
    const { container } = render(<Patch lines={[{ kind: 'ctx', text: 'same' }]} labels={labels} />);
    expect(container.querySelector('.fd-patch__sum')).toBeNull();
  });

  it('hostile text is text: nothing in it becomes an element, an attribute or a handler', () => {
    const hostile = [
      '<script>window.__pwn = 1</script>',
      '<img src=x onerror="window.__pwn = 2">',
      '<a href="javascript:window.__pwn = 3">click</a>',
      '[x](javascript:alert(1))',
      '</code></li></ol><b id="escaped">',
      '\u202Egpj.exe',
      '&lt;b&gt; &amp;',
    ];
    const hostileLines: PatchLine[] = hostile.flatMap((text) => [
      { kind: 'add' as const, text },
      { kind: 'del' as const, text },
    ]);
    const { container } = render(<Patch lines={hostileLines} labels={labels} />);
    expect(container.querySelector('script, img, a, b, [onerror], [href]')).toBeNull();
    expect(container.querySelector('#escaped')).toBeNull();
    expect(rows(container)).toHaveLength(hostileLines.length);
    expect(screen.getAllByText('<script>window.__pwn = 1</script>')).toHaveLength(2);
    expect(screen.getAllByText('&lt;b&gt; &amp;')).toHaveLength(2); // not decoded, not escaped twice
    expect((window as unknown as { __pwn?: number }).__pwn).toBeUndefined();
  });

  it('a kind it does not know is never shown as an addition', () => {
    const { container } = render(
      <Patch
        lines={[
          { kind: 'rename' as unknown as 'add', text: 'x' },
          { kind: '__proto__' as unknown as 'add', text: 'y' },
        ]}
        labels={labels}
      />,
    );
    for (const row of rows(container)) {
      expect(row.getAttribute('data-kind')).toBe('meta');
      expect(row.textContent).not.toContain('Added');
    }
  });

  it('a very long line stays inside its own scrolling block, which a keyboard can reach', () => {
    const long = 'x'.repeat(5000);
    const { container } = render(<Patch lines={[{ kind: 'add', text: long }]} labels={labels} />);
    const region = screen.getByRole('group', { name: 'Changes to README.md' });
    expect(region.classList.contains('fd-patch__scroll')).toBe(true);
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(region.contains(container.querySelector('.fd-patch__row'))).toBe(true);
    expect(container.querySelector('.fd-patch__text')!.textContent).toBe(long);
  });

  it('renders no lines as an empty list, not an error', () => {
    const { container } = render(<Patch lines={[]} labels={labels} />);
    expect(rows(container)).toHaveLength(0);
  });

  it('keeps blank lines and indentation as they are', () => {
    const { container } = render(
      <Patch
        lines={[
          { kind: 'add', text: '' },
          { kind: 'add', text: '    indented' },
        ]}
        labels={labels}
      />,
    );
    const texts = [...container.querySelectorAll('.fd-patch__text')].map((e) => e.textContent);
    expect(texts).toEqual(['', '    indented']);
  });
});
