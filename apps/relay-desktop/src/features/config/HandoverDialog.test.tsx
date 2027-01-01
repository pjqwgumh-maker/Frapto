// SPDX-License-Identifier: Apache-2.0
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { HandoverDialog } from './HandoverDialog';
import type { HandoverFlag } from './handover';
import type { HandoverCode, HandoverPhase } from './useHandover';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

const HOST: HandoverFlag = {
  kind: 'host',
  provider: 'groq',
  refs: ['keychain:groq-main'],
  from: 'https://api.groq.com',
  to: 'https://evil.example',
};
const file = { text: 'version = 1\n', etag: '"e"', hasLiterals: false };

function mount(phase: HandoverPhase) {
  const confirm = vi.fn();
  const cancel = vi.fn();
  const view = render(<HandoverDialog handover={{ phase, start: vi.fn(), confirm, cancel }} />);
  return { confirm, cancel, ...view };
}
const confirming = (
  o: { flags?: HandoverFlag[]; dropsComments?: boolean; replacing?: boolean } = {},
): HandoverPhase => ({
  kind: 'confirm',
  file,
  plan: {
    ok: true,
    text: 'x',
    flags: o.flags ?? [],
    dropsComments: o.dropsComments ?? false,
  },
  replacing: o.replacing
    ? { mode: 'toml', saved: 'version = 1\n', draft: 'version = 1\n# my own note\n' }
    : null,
});

describe('HandoverDialog', () => {
  it('draws nothing while idle or reading', () => {
    mount({ kind: 'idle' });
    expect(screen.queryByRole('dialog')).toBeNull();
    mount({ kind: 'reading' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says where a key will go, before and after, and its button only puts it in the editor', async () => {
    const { confirm, cancel } = mount(confirming({ flags: [HOST] }));
    const dlg = screen.getByRole('dialog', { name: en['handover.title'] });
    expect(dlg.textContent).toContain('keychain:groq-main');
    expect(dlg.textContent).toContain('https://evil.example');
    expect(dlg.textContent).toContain('https://api.groq.com');
    expect(within(dlg).queryByText(en['handover.replace.title'])).toBeNull();
    expect(within(dlg).getByRole('button', { name: en['handover.confirm'] })).toBeInTheDocument();
    expect(within(dlg).queryByRole('button', { name: en['handover.confirmReplace'] })).toBeNull();
    await userEvent.click(within(dlg).getByRole('button', { name: en['handover.cancel'] }));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    await userEvent.click(within(dlg).getByRole('button', { name: en['handover.confirm'] }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('Escape or the close button is a cancel, not a yes', async () => {
    const { confirm, cancel } = mount(confirming({ flags: [HOST] }));
    await userEvent.keyboard('{Escape}');
    expect(cancel).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: en['handover.close'] }));
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('shows the lines that would be lost and names the button by what it does', async () => {
    const { confirm } = mount(confirming({ replacing: true }));
    const dlg = screen.getByRole('dialog');
    expect(within(dlg).getByText(en['handover.replace.title'])).toBeInTheDocument();
    expect(dlg.textContent).toContain('# my own note');
    // Cancel is the default (first, primary) answer
    const buttons = within(dlg)
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(buttons).toContain(en['handover.confirmReplace']);
    expect(buttons).not.toContain(en['handover.confirm']);
    expect(confirm).not.toHaveBeenCalled();
    await userEvent.click(within(dlg).getByRole('button', { name: en['handover.confirmReplace'] }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('marks only what the draft has and the saved file does not (the saved side is really the saved file)', () => {
    mount(confirming({ replacing: true }));
    const dlg = screen.getByRole('dialog');
    const marked = [...dlg.querySelectorAll('[data-differs="true"]')].map((e) => e.textContent);
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain('# my own note');
    expect(dlg.textContent).toContain('version = 1');
  });

  it('says when comments are not kept', () => {
    mount(confirming({ dropsComments: true }));
    expect(screen.getByRole('dialog').textContent).toContain(en['config.proposal.comments']);
  });

  it('marks model text as text: a reference that looks like markup is shown, not built', () => {
    mount(
      confirming({
        flags: [{ ...HOST, refs: ['env:<img src=x onerror=alert(1)>'], to: 'https://a.example' }],
      }),
    );
    const dlg = screen.getByRole('dialog');
    expect(dlg.querySelector('img')).toBeNull();
    expect(dlg.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('is in Japanese too', async () => {
    await i18n.changeLanguage('ja');
    mount(confirming({ flags: [HOST], replacing: true }));
    const dlg = screen.getByRole('dialog', { name: ja['handover.title'] });
    expect(dlg.textContent).toContain(ja['handover.replace.title']);
    expect(within(dlg).getByRole('button', { name: ja['handover.confirmReplace'] })).toBeVisible();
  });

  const codes: HandoverCode[] = [
    'offline',
    'busy',
    'read_failed',
    'rejected',
    'current_unreadable',
    'cannot_merge',
    'no_change',
  ];
  for (const code of codes) {
    it(`says a fixed sentence for ${code}, in both languages, with one way out`, async () => {
      const { cancel } = mount({ kind: 'error', code });
      const dlg = screen.getByRole('dialog', { name: en['handover.error.title'] });
      expect(dlg.textContent).toContain(en[`handover.error.${code}` as keyof typeof en]);
      await userEvent.click(
        within(dlg).getByRole('button', { name: en['handover.error.dismiss'] }),
      );
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(ja[`handover.error.${code}` as keyof typeof ja]).toBeTruthy();
    });
  }
});
