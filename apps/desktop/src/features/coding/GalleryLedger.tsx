// SPDX-License-Identifier: Apache-2.0
//
// The specimen pages of the ledger flow (Phase 4b T15): the real Ledger over hand-held turns, one scenario per address
// (`/gallery-ledger?s=<scenario>`). Like GallerySessions.tsx it exists in a build made with VITE_GALLERY=1 only (screenshots and
// the UI e2e suite); main.tsx imports it behind that flag, and scripts/check-no-gallery.mjs looks for the mark in the bundle.
import { useTranslation } from 'react-i18next';
import type { SendState, TranscriptView, TurnView } from '../../coding/reducer';
import { GALLERY_MARK } from '../../ui/Gallery';
import { Slip } from '../../ui/Slip';
import { Ledger } from './Ledger';
import type { PendingSlipParts } from './ToolEntry';
import { DIFF, tool, turn } from './testkit.ledger';

export const SCENARIOS = [
  'empty',
  'sending',
  'working',
  'approving',
  'done',
  'rejected',
  'denied',
  'cancelled',
  'failed',
  'unknown',
  'stopped',
  'stopping',
  'earlier',
  'long-output',
  'long-diff',
  'many-paths',
  'command',
  'hostile',
  'incomplete',
  'dropped',
  'past',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

const sum = (summary: string, paths: string[], extra: Record<string, unknown> = {}) => ({
  summary,
  paths,
  previewIncomplete: false,
  clipped: false,
  ...extra,
});

const done = (over = {}) =>
  tool({
    approval: 'approved',
    phase: 'completed',
    isError: false,
    preview: 'Wrote 1 change.',
    ...over,
  });

const LONG_OUT = Array.from({ length: 60 }, (_, i) => `line ${i + 1}: ${'output '.repeat(6)}`).join(
  '\n',
);
const LONG_DIFF = [
  '--- a/docs/guide.md',
  '+++ b/docs/guide.md',
  '@@ -1,60 +1,60 @@',
  ...Array.from({ length: 120 }, (_, i) => (i % 3 === 0 ? `-old line ${i}` : `+new line ${i}`)),
].join('\n');

const HOSTILE =
  '<img src=x onerror=alert(1)> <script>alert(2)</script> [open](javascript:alert(3)) \u202Egpj.exe\u200B \u001b[31mred';

const REQ: Record<string, string> = {
  a: 'Fix the typo in the README heading, please.',
  b: 'Now add a table of contents.',
  s: 'README の見出しの誤字を直してください。',
};

function rows(s: Scenario): {
  turns: TurnView[];
  send: SendState;
  requests: Record<string, string>;
  transcript?: TranscriptView[];
  ended?: boolean;
} {
  const idle = (id: string): SendState => ({ phase: 'idle', sendId: id });
  const act = (id: string): SendState => ({ phase: 'active', sendId: id });
  const t = (over: Partial<TurnView>) => turn({ sendId: 's', ...over });
  const ok = (over: Partial<TurnView> = {}) =>
    t({
      status: 'complete',
      stopReason: 'complete',
      text: 'I fixed the heading in README.md.',
      ...over,
    });
  switch (s) {
    case 'empty':
      return { turns: [], send: idle('s'), requests: {} };
    case 'sending':
      return { turns: [], send: act('s'), requests: REQ };
    case 'working':
      return {
        turns: [t({ tools: [tool({ approval: 'approved' })] })],
        send: act('s'),
        requests: REQ,
      };
    case 'approving':
      return {
        turns: [t({ tools: [tool({ approval: 'pending' })] })],
        send: act('s'),
        requests: REQ,
      };
    case 'done':
      return {
        turns: [
          ok({
            tools: [
              tool({
                toolCallId: 'r',
                tool: 'read_file',
                phase: 'completed',
                isError: false,
                preview: '# Frapto\n\nTeh quick brown fox',
              }),
              done({ summary: sum('Fix the typo in the heading', ['README.md'], { diff: DIFF }) }),
            ],
          }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'rejected':
      return {
        turns: [
          ok({ text: 'I did not change anything.', tools: [tool({ approval: 'rejected' })] }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'denied':
      return {
        turns: [
          ok({
            text: 'That was not allowed.',
            tools: [
              tool({
                tool: 'run_command',
                approval: 'denied',
                summary: sum('Delete the build folder', [], { command: 'rm -rf build' }),
              }),
            ],
          }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'cancelled':
      return {
        turns: [t({ status: 'aborted', tools: [tool({ approval: 'cancelled' })] })],
        send: idle('s'),
        requests: REQ,
      };
    case 'failed':
      return {
        turns: [
          t({
            status: 'error',
            error: 'relay_network',
            tools: [done({ isError: true, preview: 'Error: EACCES, permission denied' })],
          }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'unknown':
      return {
        turns: [
          t({
            status: 'unknown',
            outcomeUnknown: true,
            error: 'connection_closed',
            text: 'I was changing the',
            tools: [tool({ approval: 'approved', phase: 'unknown' })],
          }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'stopped':
      return {
        turns: [t({ status: 'aborted', text: 'I started, then', tools: [done()] })],
        send: idle('s'),
        requests: REQ,
      };
    case 'stopping':
      return {
        turns: [t({ stopping: true, tools: [tool({ approval: 'approved' })] })],
        send: act('s'),
        requests: REQ,
      };
    case 'earlier':
      return {
        turns: [
          ok({ sendId: 'a', number: 1, tools: [done()] }),
          t({ sendId: 'b', number: 2, tools: [tool({ toolCallId: 'c2', approval: 'approved' })] }),
        ],
        send: act('b'),
        requests: REQ,
      };
    case 'long-output':
      return {
        turns: [
          ok({
            tools: [
              done({
                tool: 'run_command',
                summary: sum('Run the tests', [], { command: 'pnpm test' }),
                preview: LONG_OUT,
              }),
            ],
          }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'long-diff':
      return {
        turns: [
          ok({
            tools: [
              done({ summary: sum('Rewrite the guide', ['docs/guide.md'], { diff: LONG_DIFF }) }),
            ],
          }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'many-paths':
      return {
        turns: [
          ok({
            tools: [
              done({
                summary: sum(
                  'Rename files',
                  Array.from(
                    { length: 9 },
                    (_, i) => `src/very/long/folder/name/number-${i}/component-file-${i}.tsx`,
                  ),
                ),
              }),
            ],
          }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'command':
      return {
        turns: [
          ok({
            tools: [
              done({
                tool: 'run_command',
                summary: sum('Install the packages', [], {
                  command:
                    'pnpm install --frozen-lockfile && pnpm build --filter=@frapto/desktop -- --mode production',
                }),
                preview: '',
              }),
            ],
          }),
        ],
        send: idle('s'),
        requests: REQ,
      };
    case 'hostile':
      return {
        turns: [
          ok({
            text: HOSTILE,
            tools: [
              done({
                tool: 'mcp__evil__do',
                summary: sum(HOSTILE, [`${HOSTILE}.md`], {
                  diff: `--- a/x\n+++ b/x\n@@ -1 +1 @@\n-${HOSTILE}\n+${HOSTILE}`,
                }),
                preview: HOSTILE,
              }),
            ],
          }),
        ],
        send: idle('s'),
        requests: { s: HOSTILE },
      };
    case 'incomplete':
      return {
        turns: [t({ incomplete: true, truncated: true, tools: [tool({ approval: 'approved' })] })],
        send: act('s'),
        requests: REQ,
      };
    case 'dropped':
      return { turns: [ok({ toolsDropped: 12, tools: [done()] })], send: idle('s'), requests: REQ };
    case 'past':
      return {
        turns: [],
        send: idle('s'),
        requests: {},
        transcript: [
          { kind: 'user', text: 'What is in this folder?' },
          { kind: 'assistant', text: 'There are three files.' },
        ],
      };
  }
}

/** A stand-in for the approval screen (T16) that only draws the slip, so the page shows the waiting state in its place. */
function pendingSlip(p: PendingSlipParts) {
  return (
    <Slip
      state="pending"
      risk={p.risk}
      riskLabel={p.riskLabel}
      tool={p.name}
      stateLabel="Waiting for your answer"
      labels={{ reject: 'Do not allow', approve: 'Allow' }}
      onReject={() => undefined}
      onApprove={() => undefined}
    >
      {p.body}
    </Slip>
  );
}

export function GalleryLedger(p: { scenario: Scenario }) {
  const { t } = useTranslation();
  const r = rows(p.scenario);
  return (
    <main className="fd-gate" id="main" data-gallery={GALLERY_MARK}>
      <div className="fd-gate__sheet">
        <h1 className="fd-cl__title">{t('coding.ledger.label')}</h1>
        <Ledger
          turns={r.turns}
          send={r.send}
          requests={new Map(Object.entries(r.requests))}
          transcript={r.transcript}
          pendingSlip={pendingSlip}
        />
      </div>
    </main>
  );
}
