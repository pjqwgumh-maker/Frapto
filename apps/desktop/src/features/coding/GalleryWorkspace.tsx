// SPDX-License-Identifier: Apache-2.0
//
// The specimen pages of the coding screen's entry (Phase 4b T13): the real WorkspaceGate and TrustNote over a
// hand-held workspace API, one scenario per address (`/gallery-workspace?s=<scenario>`). Like src/ui/Gallery.tsx
// it exists in a build made with VITE_GALLERY=1 only (screenshots and the UI e2e suite); main.tsx imports it
// behind that flag, and scripts/check-no-gallery.mjs looks for the mark below in the shipped bundle.
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GALLERY_MARK } from '../../ui/Gallery';
import { TrustNote, type TrustView } from './TrustNote';
import { WorkspaceGate, type OpenedFolder } from './WorkspaceGate';
import { WorkspaceError, type WorkspaceApi } from './workspaceApi';
import { fakeWorkspaceApi, folder, type FakeScript } from './testkit.workspaceApi';

export const SCENARIOS = [
  'checking',
  'node-missing',
  'node-old',
  'empty',
  'recent',
  'recent-full',
  'refused-protected',
  'refused-missing',
  'refused-unusable',
  'non-git',
  'non-git-hostile',
  'trust',
  'trust-read',
  'trust-none',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

const LONG = '/home/aiko/' + 'nested-folder-with-a-long-name/'.repeat(12) + 'final';
const HOSTILE = '/home/aiko/dl/<img src=x onerror=alert(1)>\u202Egpj.exe\u200B';

/** The folders of the recent list: plain, Japanese, hostile, very long, one long word, and one that is gone. */
export const RECENT = [
  folder('/home/aiko/Documents/blog'),
  folder('/home/aiko/仕事/請求書 2026', { label: '請求書 2026' }),
  folder(HOSTILE, { label: '<b>pay</b>\u202Egpj.exe' }),
  folder(LONG, { label: 'final' }),
  folder('/home/aiko/' + 'a'.repeat(140), { label: 'a'.repeat(120) }),
  folder('/mnt/usb/old-project', { usable: false }),
];

function apiFor(s: Scenario): WorkspaceApi {
  const base: FakeScript = {};
  switch (s) {
    case 'checking':
      return { ...fakeWorkspaceApi(), nodeCheck: () => new Promise(() => undefined) };
    case 'node-missing':
      return fakeWorkspaceApi({ ...base, node: { ok: false } });
    case 'node-old':
      return fakeWorkspaceApi({ ...base, node: { ok: false, major: 20 } });
    case 'empty':
      return fakeWorkspaceApi(base);
    case 'recent':
      return fakeWorkspaceApi({ saved: RECENT });
    case 'recent-full':
      return fakeWorkspaceApi({
        saved: Array.from({ length: 20 }, (_, i) => folder(`/home/aiko/project-${i + 1}`)),
      });
    case 'refused-protected':
      return fakeWorkspaceApi({
        saved: RECENT.slice(0, 2),
        picks: [new WorkspaceError('refused')],
      });
    case 'refused-missing':
      return fakeWorkspaceApi({
        saved: RECENT.slice(0, 2),
        picks: [new WorkspaceError('not_found')],
      });
    case 'refused-unusable':
      return fakeWorkspaceApi({ picks: [new WorkspaceError('too_large')] });
    case 'non-git':
      return fakeWorkspaceApi({
        picks: [{ path: '/home/aiko/Documents/notes', label: 'notes' }],
        isGit: false,
      });
    case 'non-git-hostile':
      return fakeWorkspaceApi({ picks: [{ path: LONG, label: 'final' }], isGit: false });
    case 'trust':
    case 'trust-read':
    case 'trust-none':
      return fakeWorkspaceApi();
  }
}

const TRUSTS: Partial<Record<Scenario, TrustView>> = {
  trust: { permissions: 'untrusted', instructions: 'none' },
  'trust-read': { permissions: 'trusted', instructions: 'trusted' },
  'trust-none': { permissions: 'none', instructions: 'none' },
};

export function GalleryWorkspace(p: { scenario: Scenario }) {
  const { t } = useTranslation();
  const api = useMemo(() => apiFor(p.scenario), [p.scenario]);
  const [opened, setOpened] = useState<OpenedFolder | null>(null);
  const trust = TRUSTS[p.scenario];
  if (trust) {
    return (
      <main className="fd-gate" id="main" data-gallery={GALLERY_MARK}>
        <div className="fd-gate__sheet fd-ws__specimens">
          <h1 className="fd-ws__specimens-title">{t('coding.trust.title')}</h1>
          <TrustNote trust={trust} />
        </div>
      </main>
    );
  }
  return (
    <div data-gallery={GALLERY_MARK} data-opened={opened ? opened.path : ''}>
      <WorkspaceGate api={api} onOpen={setOpened} />
    </div>
  );
}
