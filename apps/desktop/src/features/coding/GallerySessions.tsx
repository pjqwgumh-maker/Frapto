// SPDX-License-Identifier: Apache-2.0
//
// The specimen pages of the past conversations (Phase 4b T14): the real SessionIndex, PastExchanges and
// WorkspacePanel over a hand-held list, one scenario per address (`/gallery-sessions?s=<scenario>`). Like
// GalleryWorkspace.tsx it exists in a build made with VITE_GALLERY=1 only (screenshots and the UI e2e suite);
// main.tsx imports it behind that flag, and scripts/check-no-gallery.mjs looks for the mark below in the shipped bundle.
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SessionRef, TranscriptView } from '../../coding/reducer';
import { GALLERY_MARK } from '../../ui/Gallery';
import { PastExchanges } from './PastExchanges';
import { SessionIndex } from './SessionIndex';
import type { TrustStatus } from './useFolderTrust';
import type { ResumeFailure, SessionListApi } from './useSessionList';
import { WorkspacePanel } from './WorkspacePanel';

export const SCENARIOS = [
  'loading',
  'empty',
  'list',
  'list-50',
  'hostile',
  'long',
  'failed',
  'resuming',
  'current',
  'result-failed',
  'result-full',
  'result-unknown',
  'result-refused',
  'new-failed',
  'live',
  'past',
  'past-hostile',
  'past-empty',
  'panel',
  'panel-loading',
  'panel-trust-failed',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

const ID = (n: number): string => {
  const a = 'abcdefghijklmnopqrstuvwxyz234567';
  let body = '';
  for (let i = 0; i < 16; i++) body += a[(n * 7 + i) % a.length];
  return `s_${body}`;
};

const PLAIN: SessionRef[] = [
  { id: ID(1), createdAt: '2026-12-30T10:12:00Z', preview: 'Fix the typos in README.md' },
  { id: ID(2), createdAt: '2026-12-29T15:40:00Z', preview: 'Add a test for the login page' },
  {
    id: ID(3),
    createdAt: '2026-12-26T09:05:00Z',
    preview: 'README の誤字を直して、目次も付けてください',
  },
  { id: ID(4), createdAt: '2026-12-21T18:30:00Z', preview: 'What does the build script do?' },
];

const HOSTILE: SessionRef[] = [
  {
    id: ID(11),
    createdAt: '2026-12-30T10:12:00Z',
    preview: '<img src=x onerror=alert(1)> <script>alert(2)</script> [open](javascript:alert(3))',
  },
  {
    id: ID(12),
    createdAt: '2026-12-29T10:12:00Z',
    preview: 'invoice\u202Egpj.exe\u200B \u001b[31mred\u001b[0m',
  },
  { id: ID(13), createdAt: 'not a date', preview: '' },
  { id: ID(14), createdAt: '', preview: 'the date is missing' },
];

const LONG: SessionRef[] = [
  {
    id: ID(21),
    createdAt: '2026-12-30T10:12:00Z',
    preview: (
      'Please read every file under the docs folder and then ' +
      'rewrite-the-introduction-'.repeat(8)
    ).slice(0, 200),
  },
  { id: ID(22), createdAt: '2026-12-29T10:12:00Z', preview: 'x'.repeat(199) },
  {
    id: ID(23),
    createdAt: '2026-12-28T10:12:00Z',
    preview: 'これは長い日本語の依頼です。'.repeat(20).slice(0, 200),
  },
  {
    id: ID(24),
    createdAt: '2026-12-27T10:12:00Z',
    preview: 'https://example.invalid/' + 'a'.repeat(170),
  },
];

const MANY: SessionRef[] = Array.from({ length: 50 }, (_, i) => ({
  id: ID(100 + i),
  createdAt: new Date(Date.UTC(2026, 11, 30 - (i % 28), 10, i % 60)).toISOString(),
  preview: `Conversation number ${i + 1}`,
}));

const PAST: TranscriptView[] = [
  { kind: 'user', text: 'Fix the typos in README.md' },
  { kind: 'assistant', text: 'I will look at the file first.' },
  { kind: 'tool', tool: 'read_file', text: '# Frapto\n\nTeh quick brown fox.' },
  { kind: 'tool', tool: 'edit_file', isError: true, text: 'The text to replace was not found.' },
  { kind: 'assistant', text: 'I changed "Teh" to "The" in README.md.' },
  { kind: 'summary', text: 'Earlier: the README was read and one typo was fixed.' },
];

const PAST_HOSTILE: TranscriptView[] = [
  { kind: 'user', text: '<b>bold</b> \u202Eevil\u202C and javascript:alert(1)' },
  {
    kind: 'tool',
    tool: '<b>mcp__evil</b>',
    text:
      '<img src=x onerror="window.__pwn=1"> <a href="javascript:alert(1)">x</a>\n' +
      'line '.repeat(30),
  },
  { kind: 'assistant', text: 'word '.repeat(800).slice(0, 4000) },
  {
    kind: 'tool',
    tool: 'run_command',
    text: 'A'.repeat(300) + '\n' + 'B'.repeat(4000).slice(0, 3000),
  },
];

function base(over: Partial<SessionListApi> = {}): SessionListApi {
  return {
    list: 'ready',
    sessions: [],
    resumingId: null,
    starting: false,
    note: undefined,
    currentId: undefined,
    reload: async () => undefined,
    resume: async () => 'opened',
    startNew: async () => 'opened',
    ...over,
  };
}

function indexFor(s: Scenario): SessionListApi {
  const note = (id: string, result: ResumeFailure) =>
    base({ sessions: PLAIN, note: { id, result } });
  switch (s) {
    case 'loading':
    case 'panel-loading':
      return base({ list: 'loading' });
    case 'empty':
      return base();
    case 'list':
    case 'panel':
    case 'panel-trust-failed':
      return base({ sessions: PLAIN, currentId: ID(2) });
    case 'list-50':
      return base({ sessions: MANY });
    case 'hostile':
      return base({ sessions: HOSTILE });
    case 'long':
      return base({ sessions: LONG });
    case 'failed':
      return base({ list: 'failed' });
    case 'resuming':
      return base({ sessions: PLAIN, resumingId: ID(1) });
    case 'current':
      return base({ sessions: PLAIN, currentId: ID(1) });
    case 'result-failed':
      return note(ID(1), 'failed');
    case 'result-full':
      return note(ID(1), 'full');
    case 'result-unknown':
      return note(ID(1), 'unknown');
    case 'result-refused':
      return note(ID(1), 'refused');
    case 'new-failed':
      return base({ sessions: PLAIN, note: { id: '', result: 'unknown' } });
    default:
      return base({ sessions: PLAIN });
  }
}

const TRUST: TrustStatus = {
  kind: 'ready',
  view: { permissions: 'untrusted', instructions: 'trusted' },
};

function Page(p: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <main className="fd-gate" id="main" data-gallery={GALLERY_MARK}>
      <div className="fd-gate__sheet">
        <h1 className="fd-ixg__title">{t('coding.index.title')}</h1>
        {p.children}
      </div>
    </main>
  );
}

/** A list that reacts to presses the way the real one does, so the page can count what would have been asked. */
function Live() {
  const [resumes, setResumes] = useState<string[]>([]);
  const [resuming, setResuming] = useState<string | null>(null);
  const index = useMemo<SessionListApi>(
    () => ({
      ...base({ sessions: PLAIN }),
      resumingId: resuming,
      resume: async (id: string) => {
        setResumes((r) => [...r, id]);
        setResuming(id); // never answers: the lock stays, so a second press must do nothing
        return 'busy';
      },
    }),
    [resuming],
  );
  return (
    <div data-resumes={resumes.length} data-resumed={resumes.join(',')}>
      <SessionIndex index={index} />
    </div>
  );
}

export function GallerySessions(p: { scenario: Scenario }) {
  const s = p.scenario;
  if (s === 'live') {
    return (
      <Page>
        <Live />
      </Page>
    );
  }
  if (s === 'past' || s === 'past-hostile' || s === 'past-empty') {
    return (
      <Page>
        <PastExchanges items={s === 'past' ? PAST : s === 'past-hostile' ? PAST_HOSTILE : []} />
      </Page>
    );
  }
  if (s.startsWith('panel')) {
    const trust: TrustStatus =
      s === 'panel-loading'
        ? { kind: 'loading' }
        : s === 'panel-trust-failed'
          ? { kind: 'failed' }
          : TRUST;
    return (
      <Page>
        <div className="fd-ixg__cols">
          <WorkspacePanel
            folder={{ path: '/home/aiko/Documents/blog', label: 'blog' }}
            trust={trust}
            index={indexFor(s)}
          />
          <PastExchanges items={PAST} />
        </div>
      </Page>
    );
  }
  return (
    <Page>
      <SessionIndex index={indexFor(s)} />
    </Page>
  );
}
