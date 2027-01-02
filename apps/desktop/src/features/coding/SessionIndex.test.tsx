// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IMMEDIATE,
  __setAnnouncerForTest,
  createAnnouncer,
  currentAnnouncer,
} from '../../app/live/announcer';
import { INITIAL_STATE, type CodingState, type SessionRef } from '../../coding/reducer';
import type { CodingController } from '../../coding/session';
import { closeRigs, connectRig, flush, type Rig } from '../../coding/testkit/rig';
import { HOSTILE_PREVIEW, SID, SID_2, SILENCE, fail } from '../../coding/testkit/script';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { SessionIndex } from './SessionIndex';
import { useSessionList, type SessionListApi } from './useSessionList';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;
async function setLang(lang: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
}
beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});
afterEach(() => closeRigs());

const ref = (id: string, preview: string, createdAt = '2026-12-30T10:00:00Z'): SessionRef => ({
  id,
  createdAt,
  preview,
});
function api(over: Partial<SessionListApi> = {}): SessionListApi {
  return {
    list: 'ready',
    sessions: [],
    resumingId: null,
    starting: false,
    note: undefined,
    currentId: undefined,
    reload: vi.fn(async () => undefined),
    resume: vi.fn(async () => 'opened' as const),
    startNew: vi.fn(async () => 'opened' as const),
    ...over,
  };
}

describe('SessionIndex: what it draws', () => {
  it('a preview is text: a tag and a script show as letters, and nothing of it becomes an element', () => {
    const { container } = render(
      <SessionIndex
        index={api({
          sessions: [
            ref(SID, '<img src=x onerror=alert(1)> <script>alert(2)</script> [a](javascript:x)'),
          ],
        })}
      />,
    );
    expect(screen.getByText(/<img src=x onerror=alert\(1\)>/)).toBeInTheDocument();
    expect(container.querySelector('img, script, a, iframe')).toBeNull();
    expect(container.innerHTML).not.toContain('onerror=alert(1)><');
  });

  it('a hidden or reversing character is shown as a code, with a sentence that says so', () => {
    render(<SessionIndex index={api({ sessions: [ref(SID, 'report\u202Egpj.exe\u200B')] })} />);
    expect(screen.getByText(/\\u\{202E\}/)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.index.hidden']!)).toBeInTheDocument();
  });

  it('a preview at the 200-character limit says it is only the beginning; a shorter one does not', () => {
    const { rerender } = render(
      <SessionIndex index={api({ sessions: [ref(SID, 'a'.repeat(200))] })} />,
    );
    expect(screen.getByText(/the first 200 characters only/)).toBeInTheDocument();
    rerender(<SessionIndex index={api({ sessions: [ref(SID, 'a'.repeat(199))] })} />);
    expect(screen.queryByText(/the first 200 characters only/)).toBeNull();
  });

  it('an empty preview is "(no title)", a missing date is "Date unknown"', () => {
    render(<SessionIndex index={api({ sessions: [ref(SID, '', '')] })} />);
    expect(screen.getByText(EN['coding.index.untitled']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.index.date_unknown']!)).toBeInTheDocument();
  });

  it('no conversations: the sentence says what to do, and "Start a new one" is there', () => {
    render(<SessionIndex index={api()} />);
    expect(screen.getByText(EN['coding.index.empty']!)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: EN['coding.index.new']! })).toBeInTheDocument();
  });

  it('loading is a sentence and the section is marked busy', () => {
    render(<SessionIndex index={api({ list: 'loading' })} />);
    expect(screen.getByText(EN['coding.index.loading']!)).toBeInTheDocument();
    expect(screen.getByRole('region', { busy: true })).toBeInTheDocument();
  });

  it('a failed read is the fixed sentence and a key; the key asks again, nothing else does', async () => {
    const a = api({ list: 'failed' });
    render(<SessionIndex index={a} />);
    expect(screen.getByText(EN['coding.index.failed']!)).toBeInTheDocument();
    expect(a.reload).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: EN['coding.index.reload']! }));
    expect(a.reload).toHaveBeenCalledTimes(1);
  });

  it('more than 50 are never drawn, and the page says it shows the first 50', () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      ref(`s_${'abcdefghijklmnop'.slice(0, 15)}${'abcdefghijklmnopqrstuvwxyz'[i % 26]}`, `p${i}`),
    );
    render(<SessionIndex index={api({ sessions: many })} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(50);
    expect(screen.getByText('Only the first 50 are shown.')).toBeInTheDocument();
  });

  it('the open one is marked with a word and aria-current; pressing it does nothing', async () => {
    const a = api({ sessions: [ref(SID, 'alpha')], currentId: SID });
    render(<SessionIndex index={a} />);
    const row = screen.getByRole('button', { name: /alpha/ });
    expect(row).toHaveAttribute('aria-current', 'true');
    expect(within(row).getByText(EN['coding.index.current']!)).toBeInTheDocument();
    await userEvent.click(row);
    expect(a.resume).not.toHaveBeenCalled();
  });

  it('while one is opening the others are inert (aria-disabled) and say nothing on a press', async () => {
    const a = api({ sessions: [ref(SID, 'first'), ref(SID_2, 'second')], resumingId: SID });
    render(<SessionIndex index={a} />);
    const other = screen.getByRole('button', { name: /second/ });
    expect(other).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(other);
    expect(a.resume).not.toHaveBeenCalled();
    expect(screen.getByText(EN['coding.index.opening']!)).toBeInTheDocument();
  });

  it('a press on a row resumes that id, once', async () => {
    const a = api({ sessions: [ref(SID, 'first'), ref(SID_2, 'second')] });
    render(<SessionIndex index={a} />);
    await userEvent.click(screen.getByRole('button', { name: /second/ }));
    expect(a.resume).toHaveBeenCalledWith(SID_2);
    expect(a.resume).toHaveBeenCalledTimes(1);
  });

  it.each(['failed', 'full', 'unknown', 'refused'] as const)(
    'the %s result is its fixed sentence under its row, in both languages, with no word of the server',
    async (result) => {
      const a = api({ sessions: [ref(SID, 'first')], note: { id: SID, result } });
      render(<SessionIndex index={a} />);
      expect(screen.getByText(EN[`coding.index.result.${result}`]!)).toBeInTheDocument();
      await setLang('ja');
      expect(screen.getByText(JA[`coding.index.result.${result}`]!)).toBeInTheDocument();
    },
  );

  it('the unknown result says it is not known and that nothing is sent again (never "failed" or "done")', () => {
    expect(EN['coding.index.result.unknown']).toMatch(/not known/);
    expect(EN['coding.index.result.unknown']).toMatch(/Nothing is sent again/);
    expect(JA['coding.index.result.unknown']).toMatch(/分かりません/);
    expect(JA['coding.index.result.unknown']).toMatch(/もう一度送りません/);
  });

  it('the words are 会話 and やり取り, never セッション', () => {
    for (const k of Object.keys(JA).filter((x) => /^coding\.(index|past|panel)\./.test(x)))
      expect(JA[k], k).not.toMatch(/セッション/);
  });

  it('says the count and the state on the list topic, and the result on the work topic', async () => {
    const { rerender } = render(<SessionIndex index={api({ sessions: [ref(SID, 'x')] })} />);
    await act(async () => {
      await Promise.resolve();
    });
    currentAnnouncer().flush();
    expect(currentAnnouncer().spoken()).toContain('1 earlier conversations found');
    rerender(
      <SessionIndex
        index={api({ sessions: [ref(SID, 'x')], note: { id: SID, result: 'unknown' } })}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    currentAnnouncer().flush();
    expect(currentAnnouncer().spoken()).toContain('not known whether');
  });
});

/* ------------------------------------------------------------------------------ with the real client */

function Harness(p: { rig: Rig }) {
  const [state, set] = useState<CodingState>(p.rig.ctl.getState() ?? INITIAL_STATE);
  useEffect(() => p.rig.ctl.subscribe(() => set(p.rig.ctl.getState())), [p.rig]);
  const index = useSessionList({ controller: p.rig.ctl as CodingController, state });
  return <SessionIndex index={index} />;
}
const resumes = (rig: Rig) => rig.fake.calls.filter((c) => c.method === 'session.resume');

describe('SessionIndex over the real client and the fake app-server', () => {
  it('lists, cleans a hostile preview, and a double press is one resume', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const rig = await connectRig({
      'session.list': {
        sessions: [
          { id: SID_2, createdAt: '2026-12-30T10:00:00Z', preview: HOSTILE_PREVIEW.slice(0, 200) },
          { id: SID, createdAt: '2026-12-29T10:00:00Z', preview: 'second' },
        ],
      },
      'session.resume': async (p: { sessionId?: string }) => {
        await held;
        return {
          sessionId: p.sessionId,
          cwd: rig.ctl.getState().workspace,
          approvalMode: 'suggest',
          route: 'frapto/auto',
          warnings: [],
          trust: { permissions: 'none', instructions: 'none' },
          transcript: [],
        } as never;
      },
    });
    const { container } = render(<Harness rig={rig} />);
    const first = await screen.findByRole('button', { name: /RED/ });
    expect(container.querySelector('img, script, a')).toBeNull();
    expect(container.textContent).not.toContain('\u001b');
    await userEvent.click(first);
    await userEvent.click(screen.getByRole('button', { name: /second/ }));
    release();
    await waitFor(() => expect(first).toHaveAttribute('aria-current', 'true'));
    expect(resumes(rig)).toHaveLength(1);
  });

  it('a resume nobody answers ends as the "not known" sentence, and pressing again is a second, deliberate request', async () => {
    const rig = await connectRig({
      'session.list': {
        sessions: [{ id: SID_2, createdAt: '2026-12-30T10:00:00Z', preview: 'alpha' }],
      },
      'session.resume': SILENCE,
    });
    const { container } = render(<Harness rig={rig} />);
    const row = await screen.findByRole('button', { name: /alpha/ });
    await userEvent.click(row);
    await act(async () => {
      await flush();
      rig.clock.advance(30_000);
    });
    await within(container).findByText(EN['coding.index.result.unknown']!);
    expect(resumes(rig)).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: /alpha/ }));
    expect(resumes(rig)).toHaveLength(2);
  });

  it("a failed list shows the fixed sentence and none of the server's", async () => {
    const rig = await connectRig({ 'session.list': fail(-32603) });
    const { container } = render(<Harness rig={rig} />);
    await screen.findByText(EN['coding.index.failed']!);
    expect(container.textContent).not.toMatch(/-32603|Internal/i);
  });
});
