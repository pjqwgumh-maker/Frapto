// SPDX-License-Identifier: Apache-2.0
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TranscriptView } from '../../coding/reducer';
import { connectRig, closeRigs } from '../../coding/testkit/rig';
import { SID_2 } from '../../coding/testkit/script';
import { EXAMPLE_RESULTS } from '../../coding/testkit/examples';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import { PastExchanges } from './PastExchanges';
import { afterEach } from 'vitest';

const EN = en as Record<string, string>;
beforeEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});
afterEach(() => closeRigs());

const item = (over: Partial<TranscriptView>): TranscriptView => ({
  kind: 'user',
  text: 'x',
  ...over,
});

describe('PastExchanges', () => {
  it('tool output from the record is text: tags, links and scripts stay letters', () => {
    const { container } = render(
      <PastExchanges
        items={[
          item({
            kind: 'tool',
            tool: 'run_command',
            isError: false,
            text: '<img src=x onerror=alert(1)><script>alert(2)</script> javascript:alert(3) [x](javascript:y)',
          }),
        ]}
      />,
    );
    expect(screen.getByText(/<script>alert\(2\)<\/script>/)).toBeInTheDocument();
    expect(container.querySelector('img, script, a, iframe, style')).toBeNull();
  });

  it('a tool is named from the closed list, not from the record; an odd name is "outside tool"', () => {
    render(
      <PastExchanges
        items={[
          item({ kind: 'tool', tool: 'read_file', text: 'a' }),
          item({ kind: 'tool', tool: '<b>mcp__evil</b>', text: 'b' }),
        ]}
      />,
    );
    expect(screen.getByText(EN['coding.tool.read_file']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.tool.unknown']!)).toBeInTheDocument();
    expect(screen.queryByText(/mcp__evil/)).toBeNull();
  });

  it('a failed tool says so in a word, not only by its look', () => {
    render(
      <PastExchanges items={[item({ kind: 'tool', tool: 'grep', isError: true, text: 'no' })]} />,
    );
    expect(screen.getByText(EN['coding.past.error']!)).toBeInTheDocument();
  });

  it('an entry of 4,000 characters shows the start and the rest on request, and the whole of it is reachable', async () => {
    const text = 'z'.repeat(4000);
    render(<PastExchanges items={[item({ kind: 'assistant', text })]} />);
    expect(screen.getByText('z'.repeat(1200) + '…')).toBeInTheDocument();
    const more = screen.getByRole('button', {
      name: EN['coding.past.more']!.replace('{{n}}', '2800'),
    });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(more);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: EN['coding.past.less']! })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('hidden and reversing characters are visible codes', () => {
    render(<PastExchanges items={[item({ text: 'a\u202Eb\u0007' })]} />);
    expect(screen.getByText(/\\u\{202E\}/)).toBeInTheDocument();
  });

  it('an empty record says so; an unknown kind is drawn as a summary, never as the user or the model', () => {
    const { rerender } = render(<PastExchanges items={[]} />);
    expect(screen.getByText(EN['coding.past.empty']!)).toBeInTheDocument();
    rerender(<PastExchanges items={[item({ kind: '__proto__' as never, text: 'q' })]} />);
    expect(screen.getByText(EN['coding.past.summary']!)).toBeInTheDocument();
  });

  it('never draws more than 100 entries', () => {
    render(
      <PastExchanges items={Array.from({ length: 130 }, (_, i) => item({ text: `t${i}` }))} />,
    );
    expect(screen.getAllByRole('listitem')).toHaveLength(100);
  });

  it('what a resume brings back goes through the reducer cap and then here (every item at most 4,000 characters)', async () => {
    const r = JSON.parse(JSON.stringify(EXAMPLE_RESULTS['session.resume']));
    r.transcript = [
      { kind: 'tool', turn: 1, tool: 'run_command', isError: false, text: '<b>ok</b>' },
      { kind: 'assistant', turn: 1, text: 'done' },
    ];
    const rig = await connectRig({ 'session.resume': r });
    expect(await rig.ctl.open({ kind: 'resume', sessionId: SID_2 })).toBe('opened');
    const tr = rig.ctl.getState().current!.transcript;
    for (const t of tr) expect(t.text.length).toBeLessThanOrEqual(4000);
    render(<PastExchanges items={tr} />);
    expect(screen.getByText('<b>ok</b>')).toBeInTheDocument();
  });
});
