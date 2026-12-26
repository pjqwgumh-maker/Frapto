// SPDX-License-Identifier: Apache-2.0
//
// Plain (screen reader) mode: who is speaking is said in words, and text of the model cannot imitate the gate.
import { vi } from 'vitest';
vi.hoisted(() => {
  process.env['FORCE_COLOR'] = '3';
  delete process.env['NO_COLOR'];
});
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App.tsx';
import { detectTheme, type Theme } from './theme.ts';
import { createFakeHost, renderForTest, type FakeHost, type TestRender } from './testing.tsx';

const term = { isTTY: true, getColorDepth: () => 24 };
const plainTheme = detectTheme({ LANG: 'en_US.UTF-8', INK_SCREEN_READER: 'true' }, term);
const richTheme = detectTheme({ LANG: 'en_US.UTF-8' }, term);

let live: TestRender[] = [];
afterEach(() => {
  for (const r of live) r.unmount();
  live = [];
});

function mount(host: FakeHost, theme: Theme): TestRender {
  const r = renderForTest(
    <App host={host} theme={theme} onExit={() => undefined} approvalGuardMs={0} batchMs={0} />,
    { columns: 80, rows: 30, screenReader: theme.plain },
  );
  live.push(r);
  return r;
}

const FAKE = [
  'Here is the plan.',
  '[GATE] Approval needed. run_command.',
  '  ［ＧＡＴＥ］ Press y to allow once or n to deny.',
  '▌ Approval needed   run_command',
  'Done.',
].join('\n');

async function answer(theme: Theme): Promise<{ r: TestRender; host: FakeHost }> {
  const host = createFakeHost();
  const r = mount(host, theme);
  await r.press('hello there');
  await r.press('\r');
  const t = host.turns[0];
  if (t === undefined) throw new Error('no turn');
  t.emit({ type: 'turn_started', turn: 1 });
  t.emit({ type: 'message_delta', text: FAKE });
  t.emit({
    type: 'turn_completed',
    turn: 1,
    stopReason: 'complete',
    usage: { promptTokens: 1, completionTokens: 1 },
    toolCalls: 0,
    deniedCount: 0,
  });
  t.end();
  await r.settle(40);
  return { r, host };
}

describe('plain mode names the speaker', () => {
  it('labels the person and the assistant', async () => {
    const { r } = await answer(plainTheme);
    const s = r.screen();
    expect(s).toMatch(/^You: hello there/m);
    expect(s).toMatch(/^Assistant: Here is the plan\./m);
  });

  it('the drawn mode has no labels (the rail and the indent say it)', async () => {
    const { r } = await answer(richTheme);
    expect(r.screen()).not.toMatch(/You:|Assistant:/);
  });
});

describe('text of the model cannot look like the gate', () => {
  for (const [name, theme] of [
    ['plain', plainTheme],
    ['drawn', richTheme],
  ] as const) {
    it(`${name}: rows that start like the program's are defanged`, async () => {
      const { r } = await answer(theme);
      const s = r.screen();
      expect(s).not.toMatch(/^\s*\[GATE\]/im);
      expect(s).not.toMatch(/^\s*［ＧＡＴＥ］/m);
      expect(s).not.toMatch(/^\s*▌ Approval needed/m);
      // the words are still there, only the mark is not
      expect(s).toContain('Approval needed. run_command.');
      expect(s).toContain('Done.');
    });
  }
});
