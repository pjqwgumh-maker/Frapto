// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_DIFF_INPUT_CHARS } from '../../coding/diffLines';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { DiffView } from './DiffView';
import { DIFF } from './testkit.ledger';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;

async function lang(l: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(l);
  });
}
beforeEach(() => lang('en'));

const draw = (diff: string, workspace?: string) =>
  render(<DiffView diff={diff} workspace={workspace} />);
const many = (n: number) =>
  [`@@ -1,${n} +1,${n} @@`, ...Array.from({ length: n }, (_, i) => `+added ${i}`)].join('\n');

describe('DiffView: the lines', () => {
  it('draws additions, removals and context with a glyph and a word, not by colour', () => {
    const { container } = draw(DIFF);
    const rows = [...container.querySelectorAll('.fd-patch__row')];
    expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual([
      'meta',
      'meta',
      'meta',
      'ctx',
      'del',
      'add',
      'ctx',
    ]);
    const add = container.querySelector('.fd-patch__row[data-kind="add"]') as HTMLElement;
    expect(add.querySelector('.fd-patch__sign')?.textContent).toBe('＋');
    expect(add.querySelector('.fr-sr')?.textContent).toBe(EN['coding.patch.add']);
    const del = container.querySelector('.fd-patch__row[data-kind="del"]') as HTMLElement;
    expect(del.querySelector('.fd-patch__sign')?.textContent).toBe('－');
    expect(screen.getByText('1 line added')).toBeInTheDocument();
    expect(screen.getByText('1 line removed')).toBeInTheDocument();
  });
  it('an empty diff says "No change" and draws no block', () => {
    const { container } = draw('');
    expect(screen.getByText(EN['coding.diff.empty']!)).toBeInTheDocument();
    expect(container.querySelector('.fd-patch')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('the block is a named group a keyboard can reach', () => {
    draw(DIFF);
    const g = screen.getByRole('group', { name: EN['coding.work.diff_region']! });
    expect(g.getAttribute('tabindex')).toBe('0');
  });
});

describe('DiffView: the first 80 lines, then the rest on request', () => {
  it('shows 80 of the lines, says "80 of N", and the button names how many are left', async () => {
    const u = userEvent.setup();
    const { container } = draw(many(200));
    expect(container.querySelectorAll('.fd-patch__row')).toHaveLength(80);
    expect(screen.getByText('Showing 80 of 201 lines')).toBeInTheDocument();
    // the legend counts every line, not only those drawn
    expect(screen.getByText('200 lines added')).toBeInTheDocument();
    const b = screen.getByRole('button', { name: 'Show the other 121 lines' });
    expect(b.getAttribute('aria-expanded')).toBe('false');
    await u.click(b);
    expect(container.querySelectorAll('.fd-patch__row')).toHaveLength(201);
    expect(screen.queryByText(/Showing 80 of/)).toBeNull();
    await u.click(screen.getByRole('button', { name: EN['coding.diff.less']! }));
    expect(container.querySelectorAll('.fd-patch__row')).toHaveLength(80);
  });
  it('a diff of 80 lines or fewer has no button and no count line', () => {
    const { container } = draw(many(60));
    expect(container.querySelectorAll('.fd-patch__row')).toHaveLength(61);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/Showing/)).toBeNull();
  });
  it('past the limit of characters it stops and says so, also when everything is open', async () => {
    const u = userEvent.setup();
    const big = '@@ -1 +1 @@\n' + '+line of text\n'.repeat(Math.ceil(MAX_DIFF_INPUT_CHARS / 12));
    const { container } = draw(big);
    expect(screen.getByText(EN['coding.diff.cut_input']!)).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: /^Show the other/ }));
    expect(container.querySelectorAll('.fd-patch__row').length).toBeLessThanOrEqual(5000);
    expect(screen.getByText(EN['coding.diff.cut_input']!)).toBeInTheDocument();
  });
  it('a line cut for length is counted and said', () => {
    draw('@@ -1 +1 @@\n+' + 'x'.repeat(100_000));
    expect(screen.getByText('Very long lines are shown only in part (1).')).toBeInTheDocument();
  });
  it('the diff itself says it left lines out', () => {
    draw('@@ -1 +1 @@\n-a\n+b\n… (9 more lines; 4 changed lines in 1 hunk not shown)');
    expect(screen.getByText(EN['coding.diff.cut_server']!)).toBeInTheDocument();
  });
  it('wrong counts in a hunk header are said, and the lines are still drawn', () => {
    const { container } = draw('@@ -1,50 +1,50 @@\n-a\n+b');
    expect(screen.getByText(EN['coding.diff.counts']!)).toBeInTheDocument();
    expect(container.querySelectorAll('.fd-patch__row')).toHaveLength(3);
  });
});

describe('DiffView: cannot show', () => {
  it('a binary file is named and its contents are not drawn', () => {
    const { container } = draw(
      'diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ',
    );
    expect(screen.getByText(EN['coding.diff.binary']!)).toBeInTheDocument();
    expect(container.querySelector('.fd-patch')).toBeNull();
    expect(screen.getByText('logo.png')).toBeInTheDocument();
    expect(screen.getByText(EN['coding.diff.change.binary']!)).toBeInTheDocument();
  });
  it('a diff that is far too large is not drawn', () => {
    const { container } = draw('+' + 'x'.repeat(MAX_DIFF_INPUT_CHARS * 5));
    expect(screen.getByText(EN['coding.diff.too_large']!)).toBeInTheDocument();
    expect(container.querySelector('.fd-patch')).toBeNull();
  });
});

describe('DiffView: files, renames, modes and paths outside the folder', () => {
  const two = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1 @@',
    '-x',
    '+y',
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+hello',
  ].join('\n');
  it('lists each file with a word for what happened and its own counts', () => {
    const { container } = draw(two, '/home/me/proj');
    const list = screen.getByRole('list', { name: EN['coding.diff.files']! });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('src/a.ts');
    expect(items[0]!.textContent).toContain(EN['coding.diff.change.modified']!);
    expect(items[1]!.textContent).toContain(EN['coding.diff.change.added']!);
    expect(container.querySelector('[data-place]:not([data-place="inside"])')).toBeNull();
  });
  it('a single ordinary file needs no list (the target is said elsewhere)', () => {
    draw(DIFF, '/home/me/proj');
    expect(screen.queryByRole('list', { name: EN['coding.diff.files']! })).toBeNull();
  });
  it('a rename with no content says what it is', () => {
    draw('diff --git a/old.txt b/new.txt\nrename from old.txt\nrename to new.txt');
    expect(screen.getByText(EN['coding.diff.change.renamed']!)).toBeInTheDocument();
    expect(screen.getByText('old.txt')).toBeInTheDocument();
    expect(screen.getByText('new.txt')).toBeInTheDocument();
  });
  it('a mode-only change says so', () => {
    draw('diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755');
    expect(screen.getByText(EN['coding.diff.change.mode']!)).toBeInTheDocument();
  });
  it.each([
    ['--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1 +1 @@\n-a\n+b', 'traversal'],
    ['--- a//etc/hosts\n+++ b//etc/hosts\n@@ -1 +1 @@\n-a\n+b', 'outside'],
    ['--- a/x\u202Ey\n+++ b/x\u202Ey\n@@ -1 +1 @@\n-a\n+b', 'unsafe'],
  ])('a path that leaves the folder is flagged in words, and still shown: %#', (d, place) => {
    const { container } = draw(d, '/home/me/proj');
    const flag = container.querySelector(`.fd-diff__flag[data-place="${place}"]`);
    expect(flag).not.toBeNull();
    expect(flag!.textContent).toContain(EN[`coding.diff.place.${place}`]!);
    expect(screen.getByText(EN['coding.diff.place_warn']!)).toBeInTheDocument();
    expect(container.querySelector('.fd-diff__path')!.textContent!.length).toBeGreaterThan(3);
  });
  it('when the folder is not known, an absolute path says it cannot be checked', () => {
    const { container } = draw('--- a//etc/hosts\n+++ b//etc/hosts\n@@ -1 +1 @@\n-a\n+b');
    expect(container.querySelector('.fd-diff__flag[data-place="unknown"]')).not.toBeNull();
  });
  it('more than 50 files: the rest is counted', () => {
    const d = Array.from(
      { length: 60 },
      (_, i) => `diff --git a/f${i} b/f${i}\n--- a/f${i}\n+++ b/f${i}\n@@ -1 +1 @@\n-a\n+b`,
    ).join('\n');
    draw(d);
    expect(
      within(screen.getByRole('list', { name: EN['coding.diff.files']! })).getAllByRole('listitem'),
    ).toHaveLength(50);
    expect(screen.getByText('10 more files are not listed.')).toBeInTheDocument();
  });
});

describe('DiffView: hostile text stays text', () => {
  const HOSTILE = [
    '@@ -0,0 +1,6 @@',
    '+<script>window.__pwn=1</script>',
    '+<img src=x onerror="window.__pwn=2">',
    '+[click](javascript:alert(3)) javascript:alert(4)',
    '+\u202Egpj.exe\u2066\u2069\u200B\u200C\u200D',
    '+nul\u0000 nel\u0085 esc\u001b[31mred',
    '+lone\ud800 surrogate',
  ].join('\n');
  it('adds no element, no link, no image and no handler; shows visible marks for the rest', () => {
    const { container } = draw(HOSTILE);
    expect(container.querySelectorAll('script, img, a, iframe, object, embed, svg').length).toBe(0);
    for (const el of container.querySelectorAll('*'))
      for (const a of el.getAttributeNames()) expect(a.startsWith('on')).toBe(false);
    expect((window as unknown as { __pwn?: number }).__pwn).toBeUndefined();
    const text = container.textContent ?? '';
    expect(text).toContain('<script>window.__pwn=1</script>');
    expect(text).toContain('⟦U+202E⟧gpj.exe⟦U+2066⟧⟦U+2069⟧⟦U+200B⟧⟦U+200C⟧⟦U+200D⟧');
    expect(text).toContain('⟦U+0000⟧');
    expect(text).toContain('⟦U+0085⟧');
    expect(text).toContain('⟦U+001B⟧[31mred');
    expect(text).toContain('⟦U+D800⟧');
    expect(/[\u202e\u2066\u2069\u200b\u0000\u0085\u001b\ud800]/.test(text)).toBe(false);
    expect(screen.getByText(EN['coding.warn.hidden']!)).toBeInTheDocument();
  });
  it('a typed lookalike of a mark is itself marked', () => {
    const { container } = draw('@@ -1 +1 @@\n+⟦U+202E⟧');
    expect(container.textContent).toContain('⟦U+27E6⟧U+202E⟦U+27E7⟧');
  });
  it('a line of 100,000 characters stays inside the block (nothing here widens the page)', () => {
    const { container } = draw('@@ -1 +1 @@\n+' + 'w'.repeat(100_000));
    const t = container.querySelector('.fd-patch__row[data-kind="add"] code')!.textContent!;
    expect(t.length).toBeLessThanOrEqual(1001);
  });
});

describe('DiffView: the totals carry a sign and a word', () => {
  it('shows a plus and a minus glyph next to the counts of each file', () => {
    const two = DIFF + '\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-x\n+y';
    const { container } = draw(two);
    for (const row of container.querySelectorAll('.fd-diff__file')) {
      expect(row.querySelector('.fd-diff__nums')!.textContent).toMatch(/＋.*－/);
    }
    expect(container.querySelectorAll('.fd-diff__file').length).toBe(2);
  });
});

describe('DiffView: copy is plain text', () => {
  it('Ctrl+A in the block selects its lines only', async () => {
    const u = userEvent.setup();
    const { container } = draw(DIFF);
    const g = screen.getByRole('group', { name: EN['coding.work.diff_region']! });
    g.focus();
    await u.keyboard('{Control>}a{/Control}');
    const sel = window.getSelection()!;
    expect(sel.rangeCount).toBe(1);
    expect(g.contains(sel.anchorNode)).toBe(true);
    expect(container.contains(sel.focusNode)).toBe(true);
  });

  it('a copy of the whole block puts plain diff text on the clipboard, without the words or glyphs', async () => {
    const u = userEvent.setup();
    draw(DIFF);
    const g = screen.getByRole('group', { name: EN['coding.work.diff_region']! });
    g.focus();
    await u.keyboard('{Control>}a{/Control}');
    const data = new Map<string, string>();
    const ev = new Event('copy', { bubbles: true, cancelable: true }) as Event & {
      clipboardData?: unknown;
    };
    ev.clipboardData = { setData: (k: string, v: string) => data.set(k, v) };
    act(() => {
      g.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    const text = data.get('text/plain')!;
    expect(text).toContain('\n-Teh quick brown fox\n+The quick brown fox\n');
    expect(text).not.toMatch(/＋|－|Added|Removed/);
  });
});

describe('DiffView: words and sources', () => {
  it('every new key has both languages, and Japanese is not the English text', () => {
    for (const k of Object.keys(EN).filter((x) => /^coding\.(diff|rail)\./.test(x))) {
      expect(JA[k], k).toBeTruthy();
      expect(JA[k], k).not.toBe(EN[k]);
    }
  });
  it('no source in src/features/coding or src/ui injects HTML', () => {
    const dirs = [join(import.meta.dirname), join(import.meta.dirname, '..', '..', 'ui')];
    let seen = 0;
    for (const d of dirs)
      for (const f of readdirSync(d)) {
        if (!/\.tsx?$/.test(f) || /\.test\.tsx?$/.test(f)) continue;
        seen++;
        const code = readFileSync(join(d, f), 'utf8');
        expect(code, f).not.toMatch(/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML/);
      }
    expect(seen).toBeGreaterThan(20);
  });
});
