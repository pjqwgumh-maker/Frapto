// SPDX-License-Identifier: Apache-2.0
//
// The specimen pages of Undo (Phase 4b T18): the real UndoPanel, its real slips and the real model, driven by a clock that moves by
// hand and by scripted answers, one scenario per address (`/gallery-undo?s=<scenario>`). Like GallerySlip.tsx it exists in a build
// made with VITE_GALLERY=1 only; main.tsx imports it behind that flag, and scripts/check-no-gallery.mjs looks for the mark in the
// bundle. The page says `data-ready="true"` when the scenario has played out, so a test waits for that and never sleeps.
// `window.__galleryRequests` holds every request the panel sent (a test reads it); `window.__galleryAdvance(ms)` moves the clock.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChangedFiles } from '../../coding/changedFiles';
import type { UndoResult } from '../../coding/session';
import { undoModelOf, type UndoRequest } from '../../coding/undoModel';
import { GALLERY_MARK } from '../../ui/Gallery';
import { UNDO_ARM_MS, UndoPanel } from './UndoPanel';

export const WORKSPACE = '/home/me/work';

export const SCENARIOS = [
  'idle',
  'running-turn',
  'unsupported',
  'nothing',
  'ask',
  'unarmed',
  'working',
  'undone',
  'partial',
  'conflict',
  'needs',
  'needs-slip',
  'blocked',
  'outside',
  'shell',
  'many',
  'hostile',
  'long-paths',
  'unknown',
  'refused',
  'nothing-restored',
  'japanese',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

class HandClock {
  t = 1_000_000;
  n = 1;
  timers = new Map<number, { at: number; cb: () => void }>();
  now = () => this.t;
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.n++;
    this.timers.set(id, { at: this.t + ms, cb });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers.delete(h as number);
  }
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      let best: [number, { at: number; cb: () => void }] | undefined;
      for (const entry of this.timers)
        if (entry[1].at <= target && (!best || entry[1].at < best[1].at)) best = entry;
      if (!best) break;
      this.timers.delete(best[0]);
      this.t = best[1].at;
      best[1].cb();
    }
    this.t = target;
  }
}

const HOSTILE =
  '<img src=x onerror=alert(1)> [x](javascript:alert(2)) \u202Egpj.exe\u200B \u001b[31mred ⟦U+202E⟧';
const LONG = `${'very-long-folder-name/'.repeat(14)}component-file-with-a-long-name.tsx`;

const file = (path: string, over: Record<string, unknown> = {}) => ({
  raw: path,
  path,
  place: 'inside' as const,
  state: 'changed' as const,
  actions: 1,
  ...over,
});
const filesOf = (...paths: string[]): ChangedFiles => ({
  files: paths.map((p) => file(p)),
  more: 0,
  ranCommand: false,
});

const report = (over: Record<string, unknown> = {}) => ({
  status: 'report',
  turn: 2,
  restored: ['README.md', 'src/app.ts'],
  removed: [],
  conflicts: [],
  outside: [],
  needsConfirmation: [],
  shellRan: false,
  fullyUndone: true,
  truncated: false,
  ...over,
});
const as = (over: Record<string, unknown> = {}): UndoResult => ({
  kind: 'report',
  model: undoModelOf(report(over), WORKSPACE),
});

const NEEDS = [
  { path: '.env', flags: ['dotenv'] },
  { path: 'deploy/.git/config', flags: ['git_internal'] },
  { path: '.bashrc', flags: ['shell_startup', 'exec_config'] },
];

interface Spec {
  expected: ChangedFiles;
  supported?: boolean;
  running?: boolean;
  /** Answers in order. */
  answers: UndoResult[];
  /** What a person does, in order. */
  steps: ('open' | 'arm' | 'confirm' | 'review0' | 'confirm-one' | 'hold')[];
}

function specOf(s: Scenario): Spec {
  const base = filesOf('README.md', 'src/app.ts');
  const go: Spec['steps'] = ['open', 'arm', 'confirm'];
  switch (s) {
    case 'running-turn':
      return { expected: base, running: true, answers: [], steps: [] };
    case 'unsupported':
      return { expected: base, supported: false, answers: [], steps: [] };
    case 'nothing':
      return { expected: filesOf(), answers: [], steps: [] };
    case 'ask':
      return { expected: base, answers: [], steps: ['open', 'arm'] };
    case 'unarmed':
      return { expected: base, answers: [], steps: ['open'] };
    case 'working':
      return { expected: base, answers: [], steps: [...go, 'hold'] };
    case 'partial':
      return {
        expected: base,
        answers: [
          as({
            fullyUndone: false,
            restored: ['README.md'],
            conflicts: [
              { path: 'src/app.ts', reason: 'modified_after' },
              { path: 'src/old.ts', reason: 'missing' },
            ],
          }),
        ],
        steps: go,
      };
    case 'conflict':
      return {
        expected: base,
        answers: [
          as({
            fullyUndone: false,
            restored: [],
            conflicts: [
              { path: 'README.md', reason: 'modified_after' },
              { path: 'src/app.ts', reason: 'modified_after' },
              { path: 'src/b.ts', reason: 'io_error' },
              { path: 'src/c.ts', reason: 'backup_unusable' },
              { path: '../escape.ts', reason: 'unsafe_path' },
            ],
          }),
        ],
        steps: go,
      };
    case 'needs':
      return {
        expected: filesOf('README.md', '.env', 'deploy/.git/config', '.bashrc'),
        answers: [
          as({
            fullyUndone: false,
            restored: ['README.md'],
            needsConfirmation: NEEDS,
            conflicts: [{ path: '.env', reason: 'needs_confirmation' }],
          }),
        ],
        steps: go,
      };
    case 'needs-slip':
      return {
        expected: filesOf('README.md', '.env'),
        answers: [as({ fullyUndone: false, restored: ['README.md'], needsConfirmation: NEEDS })],
        steps: [...go, 'review0', 'arm'],
      };
    case 'blocked':
      return {
        expected: base,
        answers: [
          as({
            fullyUndone: false,
            restored: ['README.md'],
            needsConfirmation: [
              { path: '/etc/hosts', flags: ['outside_workspace'] },
              { path: '../up/.env', flags: ['dotenv'] },
              { path: 'lnk/.ssh/config', flags: ['symlink_escape'] },
            ],
          }),
        ],
        steps: go,
      };
    case 'outside':
      return {
        expected: base,
        answers: [
          as({
            fullyUndone: false,
            restored: ['README.md'],
            outside: [
              { path: '/home/me/.bashrc', status: 'left', copyKept: true },
              { path: '/home/me/notes.txt', status: 'unchanged', copyKept: false },
              { path: '/tmp/out.log', status: 'left', copyKept: false },
            ],
          }),
        ],
        steps: go,
      };
    case 'shell':
      return { expected: base, answers: [as({ shellRan: true })], steps: go };
    case 'many':
      return {
        expected: base,
        answers: [
          as({
            restored: Array.from({ length: 300 }, (_, i) => `src/generated/file-${i}.ts`),
            truncated: true,
          }),
        ],
        steps: go,
      };
    case 'hostile':
      return {
        expected: filesOf(HOSTILE),
        answers: [
          as({
            fullyUndone: false,
            restored: [HOSTILE],
            conflicts: [{ path: `${HOSTILE}.md`, reason: 'modified_after' }],
            needsConfirmation: [{ path: `x/${HOSTILE}`, flags: ['dotenv', '<b>x</b>'] }],
          }),
        ],
        steps: go,
      };
    case 'long-paths':
      return {
        expected: filesOf(LONG, 'README.md'),
        answers: [
          as({
            restored: [LONG],
            fullyUndone: false,
            conflicts: [{ path: LONG, reason: 'modified_after' }],
          }),
        ],
        steps: go,
      };
    case 'unknown':
      return { expected: base, answers: [{ kind: 'unknown' }], steps: go };
    case 'refused':
      return { expected: base, answers: [{ kind: 'refused' }], steps: go };
    case 'nothing-restored':
      return {
        expected: base,
        answers: [
          as({
            fullyUndone: false,
            restored: [],
            conflicts: [{ path: 'README.md', reason: 'modified_after' }],
          }),
        ],
        steps: go,
      };
    case 'japanese':
      return {
        expected: filesOf('README.md', 'docs/ガイド.md'),
        answers: [
          as({
            fullyUndone: false,
            restored: ['README.md'],
            conflicts: [{ path: 'docs/ガイド.md', reason: 'modified_after' }],
            needsConfirmation: [{ path: '.env', flags: ['dotenv'] }],
            shellRan: true,
          }),
        ],
        steps: go,
      };
    case 'undone':
    case 'idle':
    default:
      return { expected: base, answers: [as()], steps: s === 'idle' ? [] : go };
  }
}

export function GalleryUndo(p: { scenario: Scenario }) {
  const { t } = useTranslation();
  const clock = useMemo(() => new HandClock(), []);
  const spec = useMemo(() => specOf(p.scenario), [p.scenario]);
  const [ready, setReady] = useState(false);
  const started = useRef(false);
  const answers = useRef([...spec.answers]);
  const hold = useRef<(() => void) | null>(null);

  const run = (req: UndoRequest): Promise<UndoResult> => {
    const w = window as unknown as { __galleryRequests?: UndoRequest[] };
    (w.__galleryRequests ??= []).push(req);
    if (spec.steps.includes('hold'))
      return new Promise<UndoResult>((r) => {
        hold.current = () => r({ kind: 'unknown' });
      });
    return Promise.resolve(answers.current.shift() ?? as());
  };

  useEffect(() => {
    (window as unknown as { __galleryAdvance: (ms: number) => void }).__galleryAdvance = (ms) =>
      clock.advance(ms);
  }, [clock]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const step = (f: () => void) => new Promise<void>((r) => setTimeout(() => (f(), r()), 40));
    const click = (sel: string) => () => {
      const el = document.querySelector<HTMLButtonElement>(sel);
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    };
    void (async () => {
      for (const s of spec.steps) {
        if (s === 'open') await step(click('[data-undo="open"]'));
        if (s === 'arm') await step(() => clock.advance(UNDO_ARM_MS));
        if (s === 'confirm') await step(click('.fd-undo > .fd-slip [data-act="approve"]'));
        if (s === 'review0') await step(click('[data-undo="review"]'));
        if (s === 'confirm-one') await step(click('.fd-undo__item .fd-slip [data-act="approve"]'));
      }
      await step(() => undefined);
      setReady(true);
    })();
  }, [spec, clock]);

  return (
    <main
      className="fd-gate"
      id="main"
      data-gallery={GALLERY_MARK}
      data-ready={ready ? 'true' : 'false'}
    >
      <div className="fd-gate__sheet">
        <h1 className="fd-cl__title">{t('coding.ledger.label')}</h1>
        <div className="fd-gal__undo">
          <UndoPanel
            supported={spec.supported ?? true}
            running={spec.running ?? false}
            expected={spec.expected}
            workspace={WORKSPACE}
            run={run}
            clock={clock}
          />
        </div>
      </div>
    </main>
  );
}
