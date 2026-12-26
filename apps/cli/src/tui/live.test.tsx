// SPDX-License-Identifier: Apache-2.0
//
// The live region (what is redrawn) stays shorter than the screen, so that scrollback is written once.
import { vi } from 'vitest';
vi.hoisted(() => {
  process.env['FORCE_COLOR'] = '3';
  delete process.env['NO_COLOR'];
});
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App.tsx';
import { detectTheme } from './theme.ts';
import { createFakeHost, renderForTest, type FakeHost, type TestRender } from './testing.tsx';

const theme = detectTheme({ LANG: 'en_US.UTF-8' }, { isTTY: true, getColorDepth: () => 24 });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let live: TestRender[] = [];
afterEach(() => {
  for (const r of live) r.unmount();
  live = [];
});

function mount(host: FakeHost, columns: number, rows: number): TestRender {
  const r = renderForTest(
    <App host={host} theme={theme} onExit={() => undefined} approvalGuardMs={0} batchMs={0} />,
    { columns, rows },
  );
  live.push(r);
  return r;
}

const count = (screen: string, needle: string): number => screen.split(needle).length - 1;

describe('a long streamed answer is written to scrollback once', () => {
  for (const [columns, rows] of [
    [80, 24],
    [80, 12],
    [40, 24],
  ] as const) {
    it(`80 lines at ${columns}x${rows}`, async () => {
      const host = createFakeHost();
      const r = mount(host, columns, rows);
      await r.press('go');
      await r.press('\r');
      const t = host.turns[0];
      if (t === undefined) throw new Error('no turn');
      t.emit({ type: 'turn_started', turn: 1 });
      for (let i = 0; i < 80; i += 4) {
        const text = [0, 1, 2, 3].map((k) => `row-${String(i + k).padStart(2, '0')} x`).join('\n');
        t.emit({ type: 'message_delta', text: `${i === 0 ? '' : '\n'}${text}` });
        await r.settle(3);
      }
      await sleep(1100); // the elapsed counter ticks; nothing may be repeated by it
      t.emit({
        type: 'turn_completed',
        turn: 1,
        stopReason: 'complete',
        usage: { promptTokens: 1, completionTokens: 1 },
        toolCalls: 0,
        deniedCount: 0,
      });
      t.end();
      await r.settle(30);
      const s = r.screen();
      for (let i = 0; i < 80; i++) {
        const needle = `row-${String(i).padStart(2, '0')} x`;
        expect(count(s, needle), needle).toBe(1);
      }
      expect(count(s, 'frapto 0.0.0-test')).toBe(1);
    });
  }
});
