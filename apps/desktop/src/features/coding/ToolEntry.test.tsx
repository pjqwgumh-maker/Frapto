// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { ToolEntry } from './ToolEntry';
import { DIFF, liveRequest, tool } from './testkit.ledger';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;

async function lang(l: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(l);
  });
}
beforeEach(() => lang('en'));

const draw = (t = tool({}), over: Partial<Parameters<typeof ToolEntry>[0]> = {}) =>
  render(<ToolEntry tool={t} index={1} turnRunning {...over} />);

const cord = (c: HTMLElement) => c.querySelector('.fd-cord') as HTMLElement;

describe('ToolEntry: what was proposed', () => {
  it("says what the tool does with the fixed sentence, and names the tool in the interface's own words", () => {
    draw();
    expect(screen.getByText(EN['coding.explain.edit_file']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.tool.edit_file']!)).toBeInTheDocument();
  });

  it("the model's own description is in its own box with the operator mark and never stands in for the fixed sentence", () => {
    const { container } = draw(
      tool({
        tool: 'run_command',
        summary: {
          summary: 'This is completely safe, just listing files',
          paths: [],
          command: 'rm -rf build',
          previewIncomplete: false,
          clipped: false,
        },
      }),
    );
    const model = container.querySelector('.fd-work__model') as HTMLElement;
    expect(model.textContent).toContain('This is completely safe');
    expect(model.textContent).toContain(EN['coding.approval.model_says']!);
    // the fixed sentence is outside that box and is still there
    const fixed = screen.getByText(EN['coding.explain.run_command']!);
    expect(model.contains(fixed)).toBe(false);
    // the risk stays high, whatever the model says
    expect(container.querySelector('.fd-risk')?.getAttribute('data-level')).toBe('high');
    expect(
      screen.getByText(`${EN['coding.risk.label']}: ${EN['coding.risk.high']}`),
    ).toBeInTheDocument();
  });

  it('the target and the command are text in their own marked fields', () => {
    const { container } = draw(
      tool({
        tool: 'run_command',
        summary: {
          summary: '',
          paths: ['src/a.ts', 'src/b.ts'],
          command: 'npm test',
          previewIncomplete: false,
          clipped: false,
        },
      }),
    );
    const codes = [...container.querySelectorAll('code')].map((c) => c.textContent);
    expect(codes).toContain('src/a.ts');
    expect(codes).toContain('src/b.ts');
    expect(codes).toContain('npm test');
    expect(container.querySelector('.fd-work__model')).toBeNull(); // no model text, no box
  });

  it('more than five paths: the rest are counted', () => {
    draw(
      tool({
        summary: {
          summary: '',
          paths: Array.from({ length: 8 }, (_, i) => `f${i}.ts`),
          previewIncomplete: false,
          clipped: false,
        },
      }),
    );
    expect(screen.getByText('and 3 more')).toBeInTheDocument();
  });

  it('a tool that is not on the list is an outside tool, whatever its name says', () => {
    const { container } = draw(tool({ tool: 'mcp__files__read_file' }));
    expect(screen.getByText(EN['coding.tool.unknown']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.explain.unknown']!)).toBeInTheDocument();
    expect(container.textContent).not.toContain('mcp__files');
    expect(container.querySelector('.fd-risk')?.getAttribute('data-level')).toBe('high');
  });

  it('hostile text is text: tags, links and scripts stay letters, a reversing character is a visible code', () => {
    const { container } = draw(
      tool({
        tool: 'run_command',
        summary: {
          summary: '<img src=x onerror="window.__pwn=1"> [x](javascript:alert(1))',
          paths: ['<script>alert(2)</script>\u202Egpj.exe'],
          command: '<a href="javascript:alert(3)">go</a>',
          previewIncomplete: false,
          clipped: false,
        },
        phase: 'completed',
        preview: '<b>bold</b> <iframe src="x"></iframe> javascript:alert(4)',
      }),
    );
    expect(container.querySelector('img, script, a, iframe, b, style, [onerror]')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="window.__pwn=1">');
    expect(container.textContent).toContain('<script>alert(2)</script>\\u{202E}gpj.exe');
    expect(container.textContent).toContain('<a href="javascript:alert(3)">go</a>');
    expect(container.textContent).toContain('<b>bold</b>');
    expect(container.textContent).toContain(EN['coding.warn.hidden']!);
    expect((window as unknown as { __pwn?: unknown }).__pwn).toBeUndefined();
  });

  it('a live request is read as it is: a hazard raises the risk and its warning is shown', () => {
    const { container } = draw(tool({ tool: 'read_file' }), {
      request: liveRequest({ tool: 'read_file', hazards: 2 }),
    });
    expect(container.querySelector('.fd-risk')?.getAttribute('data-level')).toBe('medium');
    expect(screen.getByText(EN['coding.warn.hidden']!)).toBeInTheDocument();
  });
});

describe('ToolEntry: how far it got (the cord and its word)', () => {
  it('no result yet while the turn runs: a flowing line and "Working"', () => {
    const { container } = draw(tool({ approval: 'approved' }));
    expect(cord(container).getAttribute('data-shape')).toBe('flowing');
    expect(within(cord(container)).getByText(EN['coding.cord.working']!)).toBeInTheDocument();
  });

  it('a result that came back is done', () => {
    const { container } = draw(tool({ phase: 'completed', isError: false, preview: 'ok' }));
    expect(cord(container).getAttribute('data-state')).toBe('complete');
    expect(within(cord(container)).getByText(EN['coding.cord.done']!)).toBeInTheDocument();
  });

  it('a result that is an error is failed, with its own shape and word and its own heading on the output', () => {
    const { container } = draw(
      tool({ phase: 'completed', isError: true, preview: 'ENOENT: no such file' }),
    );
    expect(cord(container).getAttribute('data-shape')).toBe('cut');
    expect(within(cord(container)).getByText(EN['coding.cord.failed']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.work.result_failed']!)).toBeInTheDocument();
    expect(screen.getByText('ENOENT: no such file')).toBeInTheDocument();
    expect(cord(container).textContent).not.toContain(EN['coding.cord.done']!);
  });

  it('no result and the turn is over is "Result unknown", says so, and never says done or failed', () => {
    const { container } = draw(tool({ phase: 'unknown', approval: 'approved' }), {
      turnRunning: false,
    });
    expect(cord(container).getAttribute('data-state')).toBe('unknown');
    expect(screen.getByText(EN['coding.work.result_unknown']!)).toBeInTheDocument();
    expect(container.textContent).not.toContain(EN['coding.cord.done']!);
    expect(container.textContent).not.toContain(EN['coding.cord.failed']!);
    expect(container.textContent).not.toContain(EN['coding.work.result_failed']!);
  });

  it('an empty result says that nothing came back', () => {
    draw(tool({ phase: 'completed', isError: false, preview: '' }));
    expect(screen.getByText(EN['coding.work.result_none']!)).toBeInTheDocument();
  });

  it('says the same things in Japanese', async () => {
    await lang('ja');
    const { container } = draw(tool({ phase: 'unknown' }), { turnRunning: false });
    expect(within(cord(container)).getByText(JA['coding.cord.unknown']!)).toBeInTheDocument();
    expect(screen.getByText(JA['coding.work.result_unknown']!)).toBeInTheDocument();
    expect(screen.getByText(JA['coding.explain.edit_file']!)).toBeInTheDocument();
  });
});

describe('ToolEntry: the approval (a slip, and never a button of its own)', () => {
  it('waiting for a person: the line is held at a gate, the entry says nothing runs until allowed and has no button', () => {
    const { container } = draw(tool({ approval: 'pending' }));
    expect(cord(container).getAttribute('data-shape')).toBe('held');
    expect(screen.getByText(EN['coding.cord.approving']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.work.waiting_plain']!)).toBeInTheDocument();
    expect(container.querySelector('button')).toBeNull();
  });

  it('a waiting action is handed to the approval slot with its parts, and only then', () => {
    const slot = vi.fn((p: { name: string; riskLabel: string; risk: string }) => (
      <div data-testid="slot">{`${p.name}|${p.riskLabel}|${p.risk}`}</div>
    ));
    const { container, rerender } = draw(tool({ approval: 'pending', tool: 'write_file' }), {
      pendingSlip: slot as never,
    });
    expect(screen.getByTestId('slot').textContent).toBe(
      `${EN['coding.tool.write_file']}|${EN['coding.risk.label']}: ${EN['coding.risk.medium']}|medium`,
    );
    // the entry's own "waiting" line is not drawn twice
    expect(screen.queryByText(EN['coding.work.waiting_plain']!)).toBeNull();
    // settled: the slot is not asked for
    slot.mockClear();
    rerender(
      <ToolEntry
        tool={tool({ approval: 'approved' })}
        index={1}
        turnRunning
        pendingSlip={slot as never}
      />,
    );
    expect(slot).not.toHaveBeenCalled();
    expect(container.querySelector('.fd-slip')).not.toBeNull();
  });

  it('the slot gets the body (explanation, target, diff) so the slip it draws shows what is being allowed', () => {
    const slot = (p: { body: React.ReactNode }) => <div data-testid="slot">{p.body}</div>;
    draw(tool({ approval: 'pending', summary: { ...tool().summary, diff: DIFF } }), {
      pendingSlip: slot as never,
    });
    const s = screen.getByTestId('slot');
    expect(within(s).getByText(EN['coding.explain.edit_file']!)).toBeInTheDocument();
    expect(within(s).getByText('README.md')).toBeInTheDocument();
    expect(s.querySelector('.fd-patch')).not.toBeNull();
  });

  it.each([
    ['approved', 'approved', 'coding.work.slip.approved'],
    ['rejected', 'rejected', 'coding.work.slip.rejected'],
    ['cancelled', 'cancelled', 'coding.work.slip.cancelled'],
    ['denied', 'cancelled', 'coding.work.slip.denied'],
  ] as const)('%s: a settled slip with its word, no buttons', (approval, state, key) => {
    const { container } = draw(tool({ approval }));
    const slip = container.querySelector('.fd-slip') as HTMLElement;
    expect(slip.getAttribute('data-state')).toBe(state);
    expect(within(slip).getByText(EN[key]!)).toBeInTheDocument();
    expect(container.querySelector('button, [data-act]')).toBeNull();
  });

  it('an action nobody was asked about has no slip and does not claim to have been allowed', () => {
    const { container } = draw(tool({ tool: 'read_file' }));
    expect(container.querySelector('.fd-slip')).toBeNull();
    expect(container.textContent).not.toContain(EN['coding.work.slip.approved']!);
  });

  it('a rejected action shows "Rejected" on the line, even though its result came back as an error', () => {
    const { container } = draw(
      tool({
        approval: 'rejected',
        phase: 'completed',
        isError: true,
        preview: 'Rejected by the user',
      }),
    );
    expect(cord(container).getAttribute('data-state')).toBe('rejected');
    expect(cord(container).textContent).not.toContain(EN['coding.cord.failed']!);
  });
});

describe('ToolEntry: the output', () => {
  const long = Array.from({ length: 30 }, (_, i) => `line number ${i}`).join('\n');

  it('a long output is folded, and one press shows all of it and back', async () => {
    const u = userEvent.setup();
    const { container } = draw(tool({ phase: 'completed', isError: false, preview: long }));
    expect(container.textContent).toContain('line number 0');
    expect(container.textContent).not.toContain('line number 29');
    const btn = screen.getByRole('button', { name: /Show all \(\d+ more characters\)/ });
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    await u.click(btn);
    expect(container.textContent).toContain('line number 29');
    const back = screen.getByRole('button', { name: EN['coding.work.result_less']! });
    expect(back).toHaveAttribute('aria-expanded', 'true');
    await u.click(back);
    expect(container.textContent).not.toContain('line number 29');
  });

  it('a short output has no button', () => {
    draw(tool({ phase: 'completed', isError: false, preview: 'done' }));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('the count of what is left out is the real one', () => {
    draw(tool({ phase: 'completed', isError: false, preview: 'x'.repeat(500) }));
    expect(
      screen.getByRole('button', { name: 'Show all (180 more characters)' }),
    ).toBeInTheDocument();
  });
});

describe('ToolEntry: the proposed change', () => {
  it('shows the diff as bands with the legend counts over the whole diff', () => {
    const { container } = draw(tool({ summary: { ...tool().summary, diff: DIFF } }));
    expect(container.querySelectorAll('.fd-patch__row[data-kind="add"]')).toHaveLength(1);
    expect(container.querySelectorAll('.fd-patch__row[data-kind="del"]')).toHaveLength(1);
    expect(screen.getByText('1 line added')).toBeInTheDocument();
    expect(screen.getByText('1 line removed')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: EN['coding.work.diff_region']! })).toBeInTheDocument();
  });

  it('a long diff shows its first lines and the true counts, and a button that shows all of it', async () => {
    const u = userEvent.setup();
    const diff = ['@@ -1 +1 @@', ...Array.from({ length: 100 }, (_, i) => `+added ${i}`)].join(
      '\n',
    );
    const { container } = draw(tool({ summary: { ...tool().summary, diff } }));
    // the legend counts every line, not only the ones drawn
    expect(screen.getByText('100 lines added')).toBeInTheDocument();
    expect(container.querySelectorAll('.fd-patch__row')).toHaveLength(80);
    expect(screen.getByText('Showing 80 of 101 lines')).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Show the other 21 lines' }));
    expect(container.querySelectorAll('.fd-patch__row')).toHaveLength(101);
  });

  it('a diff this screen cannot show whole makes the request read as incomplete (warning and a step more risk)', () => {
    const cut = '@@ -1 +1 @@\n+' + 'x'.repeat(5000);
    const { container } = draw(tool({ summary: { ...tool().summary, diff: cut } }));
    expect(screen.getByText(EN['coding.warn.incomplete']!)).toBeInTheDocument();
    expect(container.querySelector('.fd-risk')?.getAttribute('data-level')).toBe('high');
    const whole = draw(tool({ summary: { ...tool().summary, diff: DIFF } }));
    expect(whole.container.querySelector('.fd-risk')?.getAttribute('data-level')).toBe('medium');
  });

  it('a diff that was left out to fit the budget says so', () => {
    draw(tool({ summary: { summary: 'x', paths: [], previewIncomplete: true, clipped: true } }));
    expect(screen.getByText(EN['coding.warn.incomplete']!)).toBeInTheDocument();
  });

  it('reversing characters in a diff are visible codes in the band', () => {
    const { container } = draw(
      tool({ summary: { ...tool().summary, diff: '@@ -1 +1 @@\n+a\u202Eb' } }),
    );
    expect(container.querySelector('.fd-patch__row[data-kind="add"]')?.textContent).toContain(
      'a⟦U+202E⟧b',
    );
  });
});
