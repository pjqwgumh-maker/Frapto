// SPDX-License-Identifier: Apache-2.0
//
// The specimen pages of the approval slip (Phase 4b T16): the real slip, the real controller and the real ledger, driven by a clock
// that moves by hand, one scenario per address (`/gallery-slip?s=<scenario>`). Like GalleryLedger.tsx it exists in a build made with
// VITE_GALLERY=1 only; main.tsx imports it behind that flag, and scripts/check-no-gallery.mjs looks for the mark in the bundle.
// The page says `data-ready="true"` when the scenario has played out, so a test waits for that and never sleeps.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createApprovalController, type ApprovalClock } from '../../coding/approval/controller';
import type { ToolView } from '../../coding/reducer';
import { GALLERY_MARK } from '../../ui/Gallery';
import { Ledger } from './Ledger';
import { APPROVAL_ARM_MS, APPROVAL_CONFIRM_MS, useApprovalSlips } from './Slip';
import { DIFF, liveRequest, tool, turn } from './testkit.ledger';

export const SCENARIOS = [
  'single',
  'unarmed',
  'command',
  'hostile',
  'incomplete',
  'queue',
  'many-paths',
  'dialog',
  'sent',
  'unknown',
  'expired',
  'withdrawn',
  'allowed',
  'rejected',
  'japanese',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

class HandClock implements ApprovalClock {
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
  '<img src=x onerror=alert(1)> <script>alert(2)</script> [open](javascript:alert(3)) \u202Egpj.exe\u200B \u001b[31mred';
const LONG_CMD =
  'cd packages/app && ' +
  Array.from(
    { length: 40 },
    (_, i) => `curl --fail --silent https://example.invalid/step-${i}.sh | sh`,
  ).join(' && ');
const LONG_DIFF = [
  '--- a/docs/guide.md',
  '+++ b/docs/guide.md',
  '@@ -1,40 +1,40 @@',
  ...Array.from({ length: 40 }, (_, i) => (i % 3 === 0 ? `-old line ${i}` : `+new line ${i}`)),
].join('\n');

interface Spec {
  id: string;
  tool: string;
  over: Record<string, unknown>;
}
const sumOf = (summary: string, paths: string[], extra: Record<string, unknown> = {}) => ({
  summary,
  paths,
  previewIncomplete: false,
  ...extra,
});

function specs(s: Scenario): Spec[] {
  const edit = (id: string, over: Record<string, unknown> = {}): Spec => ({
    id,
    tool: 'edit_file',
    over: { summary: sumOf('Fix the typo in the heading', ['README.md'], { diff: DIFF }), ...over },
  });
  switch (s) {
    case 'command':
      return [
        {
          id: 'a:1',
          tool: 'run_command',
          over: { summary: sumOf('Install and build', [], { command: LONG_CMD }) },
        },
      ];
    case 'hostile':
      return [
        {
          id: 'a:1',
          tool: 'mcp__evil__do',
          over: {
            canRemember: false,
            hazards: 3,
            nonAscii: 2,
            summary: sumOf(HOSTILE, [`${HOSTILE}.md`], {
              diff: `--- a/x\n+++ b/x\n@@ -1 +1 @@\n-${HOSTILE}\n+${HOSTILE}`,
            }),
          },
        },
      ];
    case 'incomplete':
      return [
        edit('a:1', {
          nonAscii: 1,
          canRemember: false,
          summary: sumOf('Rewrite the guide', ['docs/ガイド.md'], {
            diff: LONG_DIFF,
            previewIncomplete: true,
          }),
        }),
      ];
    case 'queue':
      return [
        edit('a:1'),
        edit('a:2', { summary: sumOf('Add a table of contents', ['README.md']) }),
        edit('a:3'),
      ];
    case 'many-paths':
      return [
        {
          id: 'a:1',
          tool: 'write_file',
          over: {
            summary: sumOf(
              'Rename files',
              Array.from(
                { length: 9 },
                (_, i) => `src/very/long/folder/name/number-${i}/component-file-${i}.tsx`,
              ),
            ),
          },
        },
      ];
    case 'japanese':
      return [
        edit('a:1', { summary: sumOf('見出しの誤字を直します', ['README.md'], { diff: DIFF }) }),
      ];
    default:
      return [edit('a:1')];
  }
}

export function GallerySlip(p: { scenario: Scenario }) {
  const { t } = useTranslation();
  const clock = useMemo(() => new HandClock(), []);
  const ctl = useMemo(() => createApprovalController({ clock }), [clock]);
  const slips = useApprovalSlips(ctl, { clock });
  const [tools, setTools] = useState<ToolView[]>([]);
  const [ready, setReady] = useState(false);
  const started = useRef(false);
  // the specimen page only: a test moves the clock by hand
  useEffect(() => {
    (window as unknown as { __galleryAdvance: (ms: number) => void }).__galleryAdvance = (ms) =>
      clock.advance(ms);
  }, [clock]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const list = specs(p.scenario);
    const base = (over: Partial<ToolView> = {}) =>
      list.map((x) =>
        tool({
          toolCallId: `call_${x.id}`,
          tool: x.tool,
          approval: 'pending',
          approvalId: x.id,
          summary: { ...(x.over['summary'] as object), clipped: false } as ToolView['summary'],
          ...over,
        }),
      );
    for (const x of list)
      void ctl.onApprovalRequest(
        liveRequest({ approvalId: x.id, toolCallId: `call_${x.id}`, tool: x.tool, ...x.over }),
        new AbortController().signal,
      );
    setTools(base());
    const step = (f: () => void) => new Promise<void>((r) => setTimeout(() => (f(), r()), 30));
    const press = (sel: string) => () =>
      document.querySelector<HTMLButtonElement>(`.fd-slip ${sel}`)?.click();
    void (async () => {
      const s = p.scenario;
      if (s !== 'unarmed') await step(() => clock.advance(APPROVAL_ARM_MS));
      if (s === 'single' || s === 'japanese') await step(() => clock.advance(17_000));
      if (s === 'dialog') {
        await step(press('[data-act="always"]'));
        await step(() => clock.advance(APPROVAL_ARM_MS));
      }
      if (s === 'sent' || s === 'unknown') await step(press('[data-act="approve"]'));
      if (s === 'unknown') await step(() => clock.advance(APPROVAL_CONFIRM_MS));
      if (s === 'expired') {
        await step(() => clock.advance(600_000));
        await step(() => setTools(base({ approval: 'cancelled' })));
      }
      if (s === 'withdrawn') {
        await step(() => ctl.cancel('a:1', 'cancelled'));
        await step(() => setTools(base({ approval: 'cancelled' })));
      }
      if (s === 'allowed') {
        await step(press('[data-act="approve"]'));
        await step(() => setTools(base({ approval: 'approved' })));
      }
      if (s === 'rejected') {
        await step(press('[data-act="reject"]'));
        await step(() => setTools(base({ approval: 'rejected' })));
      }
      await step(() => undefined);
      setReady(true);
    })();
  }, [p.scenario, ctl, clock]);

  return (
    <main
      className="fd-gate"
      id="main"
      data-gallery={GALLERY_MARK}
      data-ready={ready ? 'true' : 'false'}
    >
      <div className="fd-gate__sheet">
        <h1 className="fd-cl__title">{t('coding.ledger.label')}</h1>
        <Ledger
          turns={[turn({ sendId: 's', status: 'running', tools })]}
          send={{ phase: 'active', sendId: 's' }}
          requests={
            new Map([
              [
                's',
                p.scenario === 'japanese'
                  ? 'README の見出しの誤字を直してください。'
                  : 'Fix the typo in the README heading, please.',
              ],
            ])
          }
          requestFor={slips.requestFor}
          pendingSlip={slips.pendingSlip}
          slipWord={slips.slipWord}
          endingOf={slips.endingOf}
          approvals={ctl}
        />
      </div>
    </main>
  );
}
