// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import { ChangeRail } from './ChangeRail';
import { tool, turn } from './testkit.ledger';

const EN = en as Record<string, string>;
beforeEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});

const edit = (path: string, over = {}) =>
  tool({
    tool: 'edit_file',
    approval: 'approved',
    phase: 'completed',
    isError: false,
    summary: { summary: '', paths: [path], previewIncomplete: false, clipped: false },
    ...over,
  });

describe('ChangeRail', () => {
  it('says what to expect when nothing was changed', () => {
    render(<ChangeRail turns={[]} />);
    expect(screen.getByRole('heading', { name: EN['coding.rail.title']! })).toBeInTheDocument();
    expect(screen.getByText(EN['coding.rail.empty']!)).toBeInTheDocument();
  });
  it('each file is text with a word for its state', () => {
    render(
      <ChangeRail
        turns={[
          turn({
            tools: [
              edit('README.md'),
              edit('b.md', { approval: 'rejected' }),
              edit('c.md', { phase: 'unknown' }),
            ],
          }),
        ]}
      />,
    );
    const items = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('README.md'),
      expect.stringContaining('b.md'),
      expect.stringContaining('c.md'),
    ]);
    expect(items[0]!.textContent).toContain(EN['coding.rail.state.changed']!);
    expect(items[1]!.textContent).toContain(EN['coding.rail.state.kept']!);
    expect(items[2]!.textContent).toContain(EN['coding.rail.state.unknown']!);
    expect(items[0]!.getAttribute('data-state')).toBe('changed');
  });
  it('a command is said not to be listed; hostile names stay text; outside paths are flagged in words', () => {
    const { container } = render(
      <ChangeRail
        workspace="/home/me/proj"
        turns={[
          turn({
            tools: [
              edit('<img src=x onerror=alert(1)>.txt'),
              edit('../../etc/passwd'),
              tool({ tool: 'run_command', approval: 'approved', phase: 'completed' }),
            ],
          }),
        ]}
      />,
    );
    expect(container.querySelectorAll('img, script, a').length).toBe(0);
    expect(screen.getByText(EN['coding.rail.command_note']!)).toBeInTheDocument();
    expect(container.querySelector('[data-place="traversal"]')!.textContent).toContain(
      EN['coding.diff.place.traversal']!,
    );
  });
  it('counts of lines use words as well as glyphs', () => {
    const diff = '--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n-x\n+y\n+z';
    render(
      <ChangeRail
        turns={[
          turn({
            tools: [
              edit('a', {
                summary: {
                  summary: '',
                  paths: ['a'],
                  diff,
                  previewIncomplete: false,
                  clipped: false,
                },
              }),
            ],
          }),
        ]}
      />,
    );
    expect(screen.getByText('2 lines added')).toBeInTheDocument();
    expect(screen.getByText('1 line removed')).toBeInTheDocument();
  });
});
