// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every live region in the source, listed. A screen reader reads each region that changes, so a
 * second place that says "3 new requests" or "the log is live" reads it twice. The ambient
 * sentences (requests, failures, the connection, the log's state, the simulation, the assistant's
 * reply) belong to the announcer in announcer.ts: one region, one update, a fixed order.
 *
 * What remains are regions that report the result of something the person just did, beside the
 * thing they did it to, and alerts for a failure that needs them now. They never speak because of
 * a relay event, so they cannot repeat the announcer. Adding a region means adding a line here
 * with the reason, which is the point of the test.
 */
const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..');
const SRC = join(ROOT, 'apps', 'relay-desktop', 'src');
const UI = join(ROOT, 'packages', 'ui', 'src');

const ALLOWED: Record<string, { count: number; why: string }> = {
  'apps/relay-desktop/src/app/live/announcer.ts': {
    count: 3,
    why: 'the one ambient region itself (role, aria-live, and the words in the comment)',
  },
  'packages/ui/src/components/Banner.tsx': {
    count: 1,
    why: 'a notice: alert for an error, status for the rest (silent for what the announcer says)',
  },
  'apps/relay-desktop/src/app/CrashScreen.tsx': { count: 1, why: 'the whole app failed: alert' },
  'apps/relay-desktop/src/app/shell/QuitGuard.tsx': {
    count: 1,
    why: 'the quit dialog could not close the relay: alert inside the dialog',
  },
  'apps/relay-desktop/src/features/assistant/AssistantError.tsx': {
    count: 1,
    why: 'the answer to the person’s question failed: alert, focused',
  },
  'apps/relay-desktop/src/features/assistant/ListenReview.tsx': {
    count: 1,
    why: 'the review changed after the person edited the question',
  },
  'apps/relay-desktop/src/features/config/ConfigScreen.tsx': {
    count: 4,
    why: 'the editor’s save state and the check result, each with role and aria-live',
  },
  'apps/relay-desktop/src/features/keys/KeyRow.tsx': {
    count: 1,
    why: 'enabling or disabling a key failed: alert beside the row',
  },
  'apps/relay-desktop/src/features/keys/ProbeLine.tsx': {
    count: 3,
    why: 'the result of the check the person just asked for',
  },
  'apps/relay-desktop/src/features/logs/LogsScreen.tsx': {
    count: 1,
    why: '"Searching…" while older requests are being read for a filter the person just set',
  },
  'apps/relay-desktop/src/features/routes/RouteEditorBar.tsx': {
    count: 2,
    why: 'the route editor’s own save state, with role and aria-live',
  },
  'apps/relay-desktop/src/features/routes/RoutesScreen.tsx': {
    count: 2,
    why: 'the selected route summary, changes only when the person picks or edits a route',
  },
  'apps/relay-desktop/src/features/routes/Patchbay.tsx': {
    count: 2,
    why: 'drag-and-drop move announcements (a keyboard drag is the person’s own action)',
  },
  'apps/relay-desktop/src/features/test/TestChatScreen.tsx': {
    count: 1,
    why: 'the result of the test chat the person just sent',
  },
};

/** Screens whose sentences the announcer owns: they must not grow a region of their own again. */
const AMBIENT = [
  'apps/relay-desktop/src/app/events/EventsProvider.tsx',
  'apps/relay-desktop/src/app/shell/Shell.tsx',
  'apps/relay-desktop/src/features/dashboard/TickStrip.tsx',
  'apps/relay-desktop/src/features/routes/SimulateSlot.tsx',
  'apps/relay-desktop/src/features/assistant/AssistantPanel.tsx',
];

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'gallery' && e.name !== 'node_modules') walk(p, out);
    } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && e.name !== 'testkit.tsx')
      out.push(p);
  }
  return out;
}

const LIVE =
  /aria-live|role="(?:status|alert|log)"|role=\{[^}]*['"](?:status|alert|log)['"]|'role', '(?:status|alert|log)'/g;

function found(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of [...walk(SRC), ...walk(UI)]) {
    const n = (readFileSync(f, 'utf8').match(LIVE) ?? []).length;
    if (n > 0) out[relative(ROOT, f)] = n;
  }
  return out;
}

describe('live regions', () => {
  it('every live region in the source is on the list, with its count', () => {
    const counts = found();
    const expected = Object.fromEntries(Object.entries(ALLOWED).map(([k, v]) => [k, v.count]));
    expect(counts).toEqual(expected);
  });

  it('the screens whose sentences the announcer owns have no region of their own', () => {
    const counts = found();
    for (const f of AMBIENT) expect(counts[f] ?? 0, f).toBe(0);
  });

  it('the screens that used to have one now offer their sentence to the announcer', () => {
    const uses = (f: string, topic: string) =>
      new RegExp(`useAnnounce\\(\\s*'${topic}'`).test(readFileSync(join(ROOT, f), 'utf8'));
    expect(uses('apps/relay-desktop/src/app/events/EventsProvider.tsx', 'requests')).toBe(true);
    expect(uses('apps/relay-desktop/src/app/shell/Shell.tsx', 'state')).toBe(true);
    expect(uses('apps/relay-desktop/src/features/dashboard/TickStrip.tsx', 'failures')).toBe(true);
    expect(uses('apps/relay-desktop/src/features/logs/LogsScreen.tsx', 'feed')).toBe(true);
    expect(uses('apps/relay-desktop/src/features/logs/LogsScreen.tsx', 'logs')).toBe(true);
    expect(uses('apps/relay-desktop/src/features/routes/SimulateSlot.tsx', 'simulate')).toBe(true);
    expect(uses('apps/relay-desktop/src/features/assistant/AssistantPanel.tsx', 'assistant')).toBe(
      true,
    );
  });

  it('the region is made in one place, and the old per-region dedupe is gone', () => {
    const all = [...walk(SRC), ...walk(UI)].map((f) => [f, readFileSync(f, 'utf8')] as const);
    expect(
      all.filter(([, s]) => /useDedupedLive|\.claim\(/.test(s)).map(([f]) => relative(ROOT, f)),
    ).toEqual([]);
    expect(all.filter(([, s]) => /data-announcer/.test(s)).map(([f]) => relative(SRC, f))).toEqual([
      'app/live/announcer.ts',
    ]);
  });

  it('a screen that says a state in a banner makes it silent (the announcer has said it)', () => {
    const shell = readFileSync(join(SRC, 'app', 'shell', 'Shell.tsx'), 'utf8');
    expect(
      (shell.match(/<Banner[^>]*\bsilent\b/g) ?? []).length +
        (shell.match(/<Banner\s+tone="[a-z]+"\s+silent/g) ?? []).length,
    ).toBeGreaterThanOrEqual(2);
    const logs = readFileSync(join(SRC, 'features', 'logs', 'LogsScreen.tsx'), 'utf8');
    expect(/<Banner tone="warn" silent title=\{t\('logs\.stale\.title'\)\}/.test(logs)).toBe(true);
  });
});
