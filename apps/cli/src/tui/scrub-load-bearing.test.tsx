// SPDX-License-Identifier: Apache-2.0
//
// Ink removes some escape sequences from text on its own. The program must not rely on that: this file replaces Ink's
// sanitiser with the identity function (so anything that reaches Ink reaches the terminal), and then sends hostile
// text through every path that shows text, expecting the terminal to receive none of it. The same payload through a bare
// <Text> is shown to get through, so the test is proving something.
import { vi } from 'vitest';
vi.hoisted(() => {
  process.env['FORCE_COLOR'] = '3';
  delete process.env['NO_COLOR'];
});
// the package's `exports` hides the file from a specifier; its real path is what the module graph knows it by
vi.mock(
  (await import('node:fs')).realpathSync(
    (await import('node:path')).join(
      (await import('node:path')).dirname(
        (await import('node:module')).createRequire(import.meta.url).resolve('ink'),
      ),
      'sanitize-ansi.js',
    ),
  ),
  () => ({ default: (t: string) => t }),
);
import { Text } from 'ink';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App.tsx';
import { detectTheme } from './theme.ts';
import { createFakeHost, renderForTest, type TestRender } from './testing.tsx';

const theme = detectTheme({ LANG: 'en_US.UTF-8' }, { isTTY: true, getColorDepth: () => 24 });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// none of these is something Ink or the program ever writes itself
const HOSTILE = [
  '\u001b]0;PWNED-TITLE\u0007',
  '\u001b[9999;9999H',
  '\u001b[?1049h',
  '\u009b31m',
  '\u009d0;PWNED\u009c',
  '\u0007',
  '\u202e',
  '\u{e0041}',
];
const payload = `before ${HOSTILE.join(' ')} after`;
const BAD = [
  /\u001b\]/,
  /\u001b\[9999/,
  /\u001b\[\?1049/,
  /[\u0080-\u009f]/,
  /\u0007/,
  /\u202e/,
  /\u{e0041}/u,
];

const expectClean = (raw: string, where: string): void => {
  for (const re of BAD) expect(re.test(raw), `${where}: ${re}`).toBe(false);
};

let live: TestRender[] = [];
afterEach(() => {
  for (const r of live) r.unmount();
  live = [];
});

describe('with Ink sanitising nothing', () => {
  it('a bare Text lets the payload through (the premise)', async () => {
    const r = renderForTest(<Text>{payload}</Text>);
    live.push(r);
    await r.settle();
    expect(r.terminal.raw.join('')).toContain('\u0007');
  });

  it('model text, the typed prompt, warnings and the gate summary reach the terminal scrubbed', async () => {
    const host = createFakeHost({ warnings: [payload] });
    const r = renderForTest(
      <App host={host} theme={theme} onExit={() => undefined} approvalGuardMs={0} batchMs={0} />,
      { columns: 100, rows: 40 },
    );
    live.push(r);
    await r.press(`ask ${payload}`);
    await r.press('\r');
    const t = host.turns[0];
    if (t === undefined) throw new Error('no turn');
    t.emit({ type: 'turn_started', turn: 1 });
    t.emit({
      type: 'message_delta',
      text: `answer ${payload}\n\n- item ${payload}\n\n\`\`\`\ncode ${payload}\n\`\`\``,
    });
    t.emit({
      type: 'tool_proposed',
      id: 'c1',
      tool: 'run_command',
      summary: {
        summary: `run ${payload}`,
        paths: [`/tmp/${payload}`],
        command: `echo ${payload}`,
      },
    });
    void host.ask(t, { id: 'c1', canRemember: true });
    await r.settle(60);
    await sleep(20);
    const raw = r.terminal.raw.join('');
    expect(raw).toContain('answer');
    expect(raw).toContain('Approval needed');
    expectClean(raw, 'live screen');
    t.emit({ type: 'message_delta', text: ` more ${payload}` });
    await r.press('n');
    await sleep(60);
    expectClean(r.terminal.raw.join(''), 'after the answer');
  });
});
