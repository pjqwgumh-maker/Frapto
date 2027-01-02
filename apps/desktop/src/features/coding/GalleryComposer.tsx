// SPDX-License-Identifier: Apache-2.0
//
// The specimen pages of the request field and the mode picker (Phase 4b T19): the real Composer and the real ModePicker with the real
// slip, answered by scripted results and a clock that moves by hand, one scenario per address (`/gallery-composer?s=<scenario>`).
// Like GalleryUndo.tsx it exists in a build made with VITE_GALLERY=1 only. The page says `data-ready="true"` when the scenario has
// played out. `window.__galleryRequests` holds what the page sent (`{send: text}`, `{stop: true}`, `{mode: m}`); `window.__galleryAdvance(ms)`
// moves the slip's clock.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ModeResult, SelectableMode, StopResult } from '../../coding/session';
import { GALLERY_MARK } from '../../ui/Gallery';
import { Composer, type ComposerLink } from './Composer';
import { MODE_ARM_MS, ModePicker } from './ModePicker';

export const SCENARIOS = [
  'idle',
  'draft',
  'over-limit',
  'invisible',
  'running',
  'stopping',
  'stop-unknown',
  'waiting',
  'closed',
  'no-conversation',
  'mode-confirm',
  'mode-armed',
  'mode-changing',
  'mode-changed',
  'mode-differs',
  'mode-refused',
  'mode-unknown',
  'mode-blocked',
  'failed-send',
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

const LONG_DRAFT = Array.from(
  { length: 14 },
  (_, i) =>
    `Step ${i + 1}: rename the helper, update every caller and keep the old name working for one release.`,
).join('\n');
const OVER = '€'.repeat(180_000); // 540 000 bytes (no line break chances: cheap to lay out)
const HIDDEN = 'Read the file\u202E and \u200Bsummarise it';

type Step = 'type' | 'send' | 'stop' | 'pick-auto' | 'arm' | 'confirm' | 'pick-suggest';

interface Spec {
  draft?: string;
  running?: boolean;
  stopping?: boolean;
  waiting?: number;
  link?: ComposerLink;
  start?: string;
  blocked?: 'running' | 'closed';
  modeAnswer?: ModeResult | 'hold';
  sendOk?: boolean;
  stopAnswer?: StopResult;
  steps: Step[];
}

function specOf(s: Scenario): Spec {
  switch (s) {
    case 'draft':
      return { draft: LONG_DRAFT, steps: ['type'] };
    case 'over-limit':
      return { draft: OVER, steps: ['type', 'send'] };
    case 'invisible':
      return { draft: HIDDEN, steps: ['type'] };
    case 'running':
      return { running: true, blocked: 'running', steps: [] };
    case 'stopping':
      return { running: true, stopping: true, blocked: 'running', steps: [] };
    case 'stop-unknown':
      return { running: true, blocked: 'running', stopAnswer: 'unknown', steps: ['stop'] };
    case 'waiting':
      return { running: true, waiting: 2, blocked: 'running', steps: [] };
    case 'closed':
      return { link: 'closed', blocked: 'closed', steps: [] };
    case 'no-conversation':
      return { link: 'no_conversation', steps: [] };
    case 'mode-confirm':
      return { steps: ['pick-auto'] };
    case 'mode-armed':
      return { steps: ['pick-auto', 'arm'] };
    case 'mode-changing':
      return { modeAnswer: 'hold', steps: ['pick-auto', 'arm', 'confirm'] };
    case 'mode-changed':
      return { steps: ['pick-auto', 'arm', 'confirm'] };
    case 'mode-differs':
      return {
        modeAnswer: { kind: 'changed', mode: 'suggest' },
        steps: ['pick-auto', 'arm', 'confirm'],
      };
    case 'mode-refused':
      return { modeAnswer: { kind: 'refused' }, steps: ['pick-auto', 'arm', 'confirm'] };
    case 'mode-unknown':
      return { modeAnswer: { kind: 'unknown' }, steps: ['pick-auto', 'arm', 'confirm'] };
    case 'mode-blocked':
      return { blocked: 'running', running: true, start: 'auto-edit', steps: [] };
    case 'failed-send':
      return {
        draft: 'Please fix the failing test in src/parse.ts',
        sendOk: false,
        steps: ['type', 'send'],
      };
    case 'japanese':
      return { draft: 'README.md の誤字を直してください。', steps: ['type'] };
    case 'idle':
    default:
      return { steps: [] };
  }
}

const w = () =>
  window as unknown as { __galleryRequests?: unknown[]; __galleryAdvance?: (ms: number) => void };
const record = (x: unknown) => void (w().__galleryRequests ??= []).push(x);

export function GalleryComposer(p: { scenario: Scenario }) {
  const { t } = useTranslation();
  const clock = useMemo(() => new HandClock(), []);
  const spec = useMemo(() => specOf(p.scenario), [p.scenario]);
  const [ready, setReady] = useState(false);
  const [mode, setMode] = useState(spec.start ?? 'suggest');
  const [stopping, setStopping] = useState(spec.stopping ?? false);
  const started = useRef(false);

  useEffect(() => {
    w().__galleryAdvance = (ms) => clock.advance(ms);
  }, [clock]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const step = (f: () => void) => new Promise<void>((r) => setTimeout(() => (f(), r()), 40));
    const click = (sel: string) => () =>
      document
        .querySelector<HTMLElement>(sel)
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    void (async () => {
      for (const s of spec.steps) {
        if (s === 'type')
          await step(() => {
            const ta = document.querySelector<HTMLTextAreaElement>('.fd-composer textarea');
            if (!ta) return;
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
              ta,
              spec.draft ?? '',
            );
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          });
        if (s === 'send') await step(click('.fd-composer [data-kind]'));
        if (s === 'stop') await step(click('.fd-composer [data-kind]'));
        if (s === 'pick-auto')
          await step(() => {
            // A press moves the focus to the button first, as a person's would.
            const b = document.querySelector<HTMLElement>(
              '.fd-mode__opt[data-mode="auto-edit"] button',
            );
            b?.focus();
            b?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          });
        if (s === 'arm') await step(() => clock.advance(MODE_ARM_MS));
        if (s === 'confirm') await step(click('.fd-mode .fd-slip [data-act="approve"]'));
      }
      await step(() => undefined);
      setReady(true);
    })();
  }, [spec, clock]);

  const onChange = (m: SelectableMode): Promise<ModeResult> | ModeResult => {
    record({ mode: m });
    const a = spec.modeAnswer ?? { kind: 'changed' as const, mode: m };
    if (a === 'hold') return new Promise<ModeResult>(() => undefined);
    if (a.kind === 'changed') setMode(a.mode);
    return a;
  };

  return (
    <main
      className="fd-gate"
      id="main"
      data-gallery={GALLERY_MARK}
      data-ready={ready ? 'true' : 'false'}
    >
      <div className="fd-gate__sheet">
        <h1 className="fd-cl__title">{t('coding.composer.region')}</h1>
        <div className="fd-gal__undo">
          <ModePicker
            mode={mode}
            {...(spec.blocked ? { blocked: spec.blocked } : {})}
            onChange={onChange}
            clock={clock}
          />
          <Composer
            running={spec.running ?? false}
            stopping={stopping}
            waiting={spec.waiting ?? 0}
            link={spec.link ?? 'ready'}
            mode={mode}
            draftKey={`gallery-${p.scenario}`}
            onSend={(text) => {
              record({ send: text.length > 200 ? `${text.slice(0, 200)}…` : text });
              return spec.sendOk ?? true;
            }}
            onStop={() => {
              record({ stop: true });
              const a = spec.stopAnswer ?? 'asked';
              if (a === 'asked') setStopping(true);
              return a;
            }}
            onReconnect={() => record({ reconnect: true })}
          />
        </div>
      </div>
    </main>
  );
}
