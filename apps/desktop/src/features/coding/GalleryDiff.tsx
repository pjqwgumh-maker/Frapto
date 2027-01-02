// SPDX-License-Identifier: Apache-2.0
//
// The specimen pages of the diff display (Phase 4b T17): the real Ledger (a proposed change in its slip) and the real ChangeRail over
// hand-held turns, one scenario per address (`/gallery-diff?s=<scenario>`). Like GalleryLedger.tsx it exists in a build made with
// VITE_GALLERY=1 only; main.tsx imports it behind that flag, and scripts/check-no-gallery.mjs looks for the mark in the bundle.
import { useTranslation } from 'react-i18next';
import type { SendState, TurnView } from '../../coding/reducer';
import { GALLERY_MARK } from '../../ui/Gallery';
import { Slip } from '../../ui/Slip';
import { ChangeRail } from './ChangeRail';
import { Ledger } from './Ledger';
import type { PendingSlipParts } from './ToolEntry';
import { DIFF, tool, turn } from './testkit.ledger';

export const WORKSPACE = '/home/me/proj';

export const SCENARIOS = [
  'basic',
  'empty',
  'long',
  'huge',
  'hostile',
  'binary',
  'rename',
  'mode',
  'many-files',
  'outside',
  'bad-counts',
  'server-cut',
  'long-line',
  'pending-cut',
  'pending-whole',
  'rail',
  'rail-empty',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

const hunk = (n: number, label = 'added') => [
  `@@ -0,0 +1,${n} @@`,
  ...Array.from(
    { length: n },
    (_, i) => `+${label} line ${i + 1}, with some words to make it look like text`,
  ),
];

const LONG = ['--- a/docs/guide.md', '+++ b/docs/guide.md', ...hunk(200)].join('\n');
const HUGE = [
  '--- a/data/table.csv',
  '+++ b/data/table.csv',
  '@@ -0,0 +1,20000 @@',
  ...Array.from({ length: 20_000 }, (_, i) => `+row ${i},value,another value,more`),
].join('\n');
const HOSTILE = [
  '--- a/notes/\u202Egpj.exe',
  '+++ b/notes/\u202Egpj.exe',
  '@@ -0,0 +1,9 @@',
  '+<script>window.__pwn=1</script>',
  '+<img src=x onerror="window.__pwn=2">',
  '+[open](javascript:alert(3)) javascript:alert(4)',
  '+\u202Egpj.exe \u2066hidden\u2069 zero\u200Bwidth\u200D joiner',
  '+NUL\u0000 NEL\u0085 ESC\u001b[31mred\u001b[0m',
  '+lone surrogate \ud800 and a typed lookalike ⟦U+202E⟧',
  '+' + 'very-long-token-'.repeat(6_000),
  '+last line',
  '+\\u{202E} (already escaped by the server)',
].join('\n');
const BINARY = [
  'diff --git a/assets/logo.png b/assets/logo.png',
  'index 1111111..2222222 100644',
  'Binary files a/assets/logo.png and b/assets/logo.png differ',
].join('\n');
const RENAME = [
  'diff --git a/docs/old-name.md b/docs/new-name.md',
  'similarity index 100%',
  'rename from docs/old-name.md',
  'rename to docs/new-name.md',
].join('\n');
const MODE = [
  'diff --git a/scripts/run.sh b/scripts/run.sh',
  'old mode 100644',
  'new mode 100755',
].join('\n');
const MANY = Array.from(
  { length: 60 },
  (_, i) =>
    `diff --git a/src/f${i}.ts b/src/f${i}.ts\n--- a/src/f${i}.ts\n+++ b/src/f${i}.ts\n@@ -1 +1 @@\n-old ${i}\n+new ${i}`,
).join('\n');
const OUTSIDE = [
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1 +1 @@',
  '-a',
  '+b',
  '--- a/../../etc/hosts',
  '+++ b/../../etc/hosts',
  '@@ -1 +1 @@',
  '-127.0.0.1 localhost',
  '+127.0.0.1 example.test',
  '--- a//home/me/other/secret.txt',
  '+++ b//home/me/other/secret.txt',
  '@@ -0,0 +1 @@',
  '+leak',
].join('\n');
const BAD_COUNTS = ['--- a/x.txt', '+++ b/x.txt', '@@ -1,50 +1,2 @@', ' keep', '-old', '+new'].join(
  '\n',
);
const SERVER_CUT = [
  '--- a/big.ts',
  '+++ b/big.ts',
  '@@ -1,4 +1,4 @@',
  '-a',
  '+b',
  '… (312 more lines; 140 changed lines in 9 hunks not shown)',
].join('\n');
const LONG_LINE = [
  '--- a/min.js',
  '+++ b/min.js',
  '@@ -1 +1 @@',
  '-x',
  '+' + 'minified(a,b,c);'.repeat(12_000),
].join('\n');

const edit = (diff: string | undefined, over = {}) =>
  tool({
    approval: 'approved',
    phase: 'completed',
    isError: false,
    preview: 'Wrote 1 change.',
    summary: {
      summary: 'Update the file',
      paths: ['README.md'],
      ...(diff !== undefined ? { diff } : {}),
      previewIncomplete: false,
      clipped: false,
    },
    ...over,
  });

function turnsOf(s: Scenario): { turns: TurnView[]; send: SendState } {
  const send: SendState = { phase: 'idle', sendId: 's' };
  const one = (...tools: ReturnType<typeof tool>[]): TurnView[] => [
    turn({ sendId: 's', status: 'complete', stopReason: 'complete', text: 'Done.', tools }),
  ];
  switch (s) {
    case 'basic':
      return { turns: one(edit(DIFF)), send };
    case 'empty':
      return { turns: one(edit('')), send };
    case 'long':
      return {
        turns: one(edit(LONG, { summary: { ...edit(LONG).summary, paths: ['docs/guide.md'] } })),
        send,
      };
    case 'huge':
      return {
        turns: one(edit(HUGE, { summary: { ...edit(HUGE).summary, paths: ['data/table.csv'] } })),
        send,
      };
    case 'hostile':
      return {
        turns: one(
          edit(HOSTILE, { summary: { ...edit(HOSTILE).summary, paths: ['notes/\u202Egpj.exe'] } }),
        ),
        send,
      };
    case 'binary':
      return {
        turns: one(
          edit(BINARY, { summary: { ...edit(BINARY).summary, paths: ['assets/logo.png'] } }),
        ),
        send,
      };
    case 'rename':
      return {
        turns: one(
          edit(RENAME, { summary: { ...edit(RENAME).summary, paths: ['docs/new-name.md'] } }),
        ),
        send,
      };
    case 'mode':
      return {
        turns: one(edit(MODE, { summary: { ...edit(MODE).summary, paths: ['scripts/run.sh'] } })),
        send,
      };
    case 'many-files':
      return {
        turns: one(edit(MANY, { summary: { ...edit(MANY).summary, paths: ['src/f0.ts'] } })),
        send,
      };
    case 'outside':
      return {
        turns: one(
          edit(OUTSIDE, {
            summary: { ...edit(OUTSIDE).summary, paths: ['src/app.ts', '../../etc/hosts'] },
          }),
        ),
        send,
      };
    case 'bad-counts':
      return {
        turns: one(
          edit(BAD_COUNTS, { summary: { ...edit(BAD_COUNTS).summary, paths: ['x.txt'] } }),
        ),
        send,
      };
    case 'server-cut':
      return {
        turns: one(
          edit(SERVER_CUT, { summary: { ...edit(SERVER_CUT).summary, paths: ['big.ts'] } }),
        ),
        send,
      };
    case 'long-line':
      return {
        turns: one(edit(LONG_LINE, { summary: { ...edit(LONG_LINE).summary, paths: ['min.js'] } })),
        send,
      };
    case 'pending-cut':
      return {
        turns: [
          turn({
            sendId: 's',
            tools: [
              edit(LONG_LINE, {
                approval: 'pending',
                phase: 'proposed',
                summary: { ...edit(LONG_LINE).summary, paths: ['min.js'] },
              }),
            ],
          }),
        ],
        send: { phase: 'active', sendId: 's' },
      };
    case 'pending-whole':
      return {
        turns: [
          turn({ sendId: 's', tools: [edit(DIFF, { approval: 'pending', phase: 'proposed' })] }),
        ],
        send: { phase: 'active', sendId: 's' },
      };
    case 'rail':
      return {
        turns: one(
          edit(DIFF),
          edit(undefined, {
            summary: { ...edit(undefined).summary, paths: ['docs/b.md'] },
            approval: 'rejected',
          }),
          edit(undefined, {
            summary: { ...edit(undefined).summary, paths: ['../../etc/hosts'] },
            approval: 'pending',
            phase: 'proposed',
          }),
          edit(undefined, {
            summary: { ...edit(undefined).summary, paths: ['c\u202Ed.txt'] },
            phase: 'unknown',
          }),
          edit(undefined, {
            summary: { ...edit(undefined).summary, paths: ['e.txt'] },
            isError: true,
          }),
          tool({ tool: 'run_command', approval: 'approved', phase: 'completed' }),
        ),
        send,
      };
    case 'rail-empty':
      return { turns: [], send };
  }
}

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

export function GalleryDiff(p: { scenario: Scenario }) {
  const { t } = useTranslation();
  const r = turnsOf(p.scenario);
  return (
    <main className="fd-gate" id="main" data-gallery={GALLERY_MARK}>
      <div className="fd-gate__sheet">
        <h1 className="fd-cl__title">{t('coding.ledger.label')}</h1>
        <div className="fd-gal__diff">
          {r.turns.length > 0 && (
            <Ledger
              turns={r.turns}
              send={r.send}
              requests={new Map([['s', 'Please update the file.']])}
              pendingSlip={pendingSlip}
              workspace={WORKSPACE}
            />
          )}
          <ChangeRail turns={r.turns} workspace={WORKSPACE} />
        </div>
      </div>
    </main>
  );
}
