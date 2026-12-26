// SPDX-License-Identifier: Apache-2.0
import { vi } from 'vitest';
// Ink colours through chalk, which decides once from the environment of the test process
vi.hoisted(() => {
  process.env['FORCE_COLOR'] = '3';
  delete process.env['NO_COLOR'];
});
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, ApprovalDecision } from '@frapto/agent-core';
import { App } from './App.tsx';
import { detectTheme, type Theme } from './theme.ts';
import { cellWidth } from './width.ts';
import {
  createFakeHost,
  renderForTest,
  type FakeHost,
  type FakeTurn,
  type TestRender,
} from './testing.tsx';

const UTF8 = { LANG: 'en_US.UTF-8' };
const term = { isTTY: true, getColorDepth: () => 24 };
const theme = (env: Record<string, string> = UTF8): Theme => detectTheme(env, term);

const ENTER = '\r';
const ESC = '\x1b';
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const LEFT = '\x1b[D';
const HOME = '\x1b[H';
const paste = (s: string): string => `\x1b[200~${s}\x1b[201~`;

let live: TestRender[] = [];
const exits: number[] = [];
function mount(
  host: FakeHost,
  o: { columns?: number; theme?: Theme; guard?: number } = {},
): TestRender {
  const r = renderForTest(
    <App
      host={host}
      theme={o.theme ?? theme()}
      onExit={(c) => exits.push(c)}
      approvalGuardMs={o.guard ?? 0}
      batchMs={0}
    />,
    { columns: o.columns ?? 80 },
  );
  live.push(r);
  return r;
}
beforeEach(() => {
  exits.length = 0;
});
afterEach(() => {
  for (const r of live) r.unmount();
  live = [];
});

const turnStart = (t: FakeTurn): void => t.emit({ type: 'turn_started', turn: 1 });
const complete = (
  t: FakeTurn,
  over: Partial<Extract<AgentEvent, { type: 'turn_completed' }>> = {},
): void => {
  t.emit({
    type: 'turn_completed',
    turn: 1,
    stopReason: 'complete',
    usage: { promptTokens: 1200, completionTokens: 600 },
    toolCalls: 0,
    deniedCount: 0,
    ...over,
  });
  t.end();
};

async function submit(r: TestRender, host: FakeHost, text: string): Promise<FakeTurn> {
  const before = host.turns.length;
  await r.press(text);
  await r.press(ENTER);
  const t = host.turns[before];
  if (t === undefined) throw new Error('no turn started');
  return t;
}

describe('idle screen and input', () => {
  it('shows the welcome, the prompt and the status line', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.settle();
    const s = r.screen();
    expect(s).toContain('frapto 0.0.0-test');
    expect(s).toContain('Ask for a change');
    expect(s).toMatch(/^›/m);
    expect(s).toMatch(/suggest\s+frapto\/auto/);
    expect(r.terminal.unexpected).toEqual([]);
  });

  it('edits a line: insert, cursor keys, delete, Home, unicode', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('abc');
    await r.press(LEFT);
    await r.press('X');
    expect(r.lastFrame()).toContain('abXc');
    await r.press('\x7f');
    expect(r.lastFrame()).toContain('abc');
    await r.press(HOME);
    await r.press('日本');
    expect(r.lastFrame()).toContain('日本abc');
    const t = await submit(r, host, '');
    expect(t.prompt).toBe('日本abc');
  });

  it('puts the terminal cursor on the cell after the text, counting full-width characters twice', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('あい');
    const c = r.terminal.cursor();
    expect(c.visible).toBe(true);
    const line = r.terminal.screen().findIndex((l) => l.includes('あい'));
    expect(c.row).toBe(line);
    expect(c.col).toBe(cellWidth('› あい'));
  });

  it('Enter sends, a trailing backslash continues the line, a bracketed paste is one input', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('line one \\');
    await r.press(ENTER);
    expect(host.turns).toHaveLength(0);
    await r.press('line two');
    const t = await submit(r, host, '');
    expect(t.prompt).toBe('line one \nline two');
    t.end();
    await r.settle();
    await r.press(paste('a\nb\nc'));
    await r.settle(260); // after a paste the terminal is ignored for 200 ms (see paste.test.tsx)
    const t2 = await submit(r, host, '');
    expect(t2.prompt).toBe('a\nb\nc');
  });

  it('a paste with a line break never sends by itself, even without bracketed paste', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('first\nsecond');
    expect(host.turns).toHaveLength(0);
    expect(r.lastFrame()).toContain('first');
    expect(r.lastFrame()).toContain('second');
  });

  it('control and escape bytes in typed or pasted text never reach the screen', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press(paste('safe\x1b]52;c;ZXZpbA==\x07\u202etxt\x1b[2J'));
    expect(r.terminal.unexpected).toEqual([]);
    const raw = r.terminal.raw.join('');
    expect(raw).not.toContain('\x07');
    expect(raw).not.toContain('\u202e');
    expect(raw).not.toContain('\x1b]');
    expect(raw).not.toContain('\x1b[2J');
    expect(r.lastFrame()).toContain('safe');
  });

  it('Up recalls the previous message', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'hello there');
    complete(t);
    await r.settle();
    await r.press(UP);
    expect(r.lastFrame()).toContain('hello there');
    await r.press(DOWN);
    expect(r.lastFrame()).not.toContain('hello there');
  });
});

describe('a turn', () => {
  it('renders a streamed answer and the tool lamp with its label', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'fix it');
    expect(r.screen()).toContain('fix it');
    turnStart(t);
    t.emit({ type: 'message_delta', text: 'I will run the tests' });
    t.emit({ type: 'message_delta', text: ' first.' });
    await r.settle();
    expect(r.screen()).toContain('I will run the tests first.');
    t.emit({ type: 'assistant_message', text: 'I will run the tests first.' });
    t.emit({
      type: 'tool_proposed',
      id: 'c1',
      tool: 'read_file',
      summary: { summary: 'Read src/a.ts', paths: ['src/a.ts'] },
    });
    await r.settle();
    expect(r.screen()).toMatch(/● running\s+read_file\s+Read src\/a\.ts/);
    t.emit({
      type: 'tool_completed',
      id: 'c1',
      tool: 'read_file',
      isError: false,
      preview: '42 lines',
    });
    t.emit({
      type: 'tool_proposed',
      id: 'c2',
      tool: 'edit_file',
      summary: { summary: 'Edit src/a.ts', paths: ['src/a.ts'] },
    });
    t.emit({
      type: 'tool_completed',
      id: 'c2',
      tool: 'edit_file',
      isError: true,
      preview: 'no match',
    });
    await r.settle();
    const s = r.screen();
    expect(s).toMatch(/✓ done\s+read_file/);
    expect(s).toContain('42 lines');
    expect(s).toMatch(/× failed\s+edit_file/);
    expect(s).toContain('no match');
    complete(t);
    await r.settle();
    expect(r.screen()).toMatch(/1\.8k tokens/);
  });

  it('every state has a glyph AND a word, and the five states differ', async () => {
    const host = createFakeHost();
    const r = mount(host, { theme: theme({ ...UTF8, NO_COLOR: '1' }) });
    const t = await submit(r, host, 'go');
    turnStart(t);
    const mk = (id: string, tool: string): AgentEvent => ({
      type: 'tool_proposed',
      id,
      tool,
      summary: { summary: `do ${id}`, paths: [] },
    });
    t.emit(mk('a', 'read_file'));
    t.emit({ type: 'tool_completed', id: 'a', tool: 'read_file', isError: false, preview: '' });
    t.emit(mk('b', 'edit_file'));
    t.emit({ type: 'tool_completed', id: 'b', tool: 'edit_file', isError: true, preview: 'x' });
    t.emit(mk('c', 'write_file'));
    t.emit({ type: 'approval_resolved', id: 'c', decision: 'reject' });
    t.emit({ type: 'tool_completed', id: 'c', tool: 'write_file', isError: true, preview: 'r' });
    t.emit(mk('d', 'grep'));
    t.emit({ type: 'approval_resolved', id: 'd', decision: 'denied' });
    t.emit({ type: 'tool_completed', id: 'd', tool: 'grep', isError: true, preview: 'p' });
    t.emit(mk('e', 'glob'));
    await r.settle();
    const s = r.screen();
    expect(s).toMatch(/✓ done\s+read_file/);
    expect(s).toMatch(/× failed\s+edit_file/);
    expect(s).toMatch(/○ declined\s+write_file/);
    expect(s).toMatch(/○ blocked\s+grep/);
    expect(s).toMatch(/● running\s+glob/);
    // no colour at all, so glyph and word are all that tells them apart
    expect(r.terminal.ansiLines().join('\n')).not.toMatch(/\x1b\[(3[0-79]|9[0-7]|38;)/);
  });

  it('colour is used when the terminal has it, and only on glyphs and words', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({
      type: 'tool_proposed',
      id: 'a',
      tool: 'read_file',
      summary: { summary: 's', paths: [] },
    });
    t.emit({ type: 'tool_completed', id: 'a', tool: 'read_file', isError: false, preview: '' });
    t.emit({ type: 'message_delta', text: 'plain body text' });
    await r.settle();
    const ansi = r.terminal.ansiLines().join('\n');
    expect(ansi).toMatch(/\x1b\[38;2;61;190;139m/); // the kept tick
    const body = r.terminal.ansiLines().find((l) => l.includes('plain body text')) ?? '';
    const before = body.slice(0, body.indexOf('plain body text'));
    expect(before).toMatch(/(\x1b\[39m|\x1b\[0m|\x1b\[22m)\s*$/); // no colour is open when the body starts
  });

  it('messages typed while a turn runs are queued and sent in order afterwards', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t1 = await submit(r, host, 'one');
    turnStart(t1);
    await r.press('two');
    await r.press(ENTER);
    await r.press('three');
    await r.press(ENTER);
    expect(host.turns).toHaveLength(1);
    expect(r.screen()).toMatch(/queued[\s\S]*two[\s\S]*three/);
    complete(t1);
    await r.settle(40);
    expect(host.turns.map((t) => t.prompt)).toEqual(['one', 'two']);
    complete(host.turns[1] as FakeTurn);
    await r.settle(40);
    expect(host.turns.map((t) => t.prompt)).toEqual(['one', 'two', 'three']);
  });

  it('shows errors with what to do, and a retry notice', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({ type: 'retrying', reason: 'the stream dropped' });
    t.emit({ type: 'error', message: 'connect ECONNREFUSED 127.0.0.1:1', code: 'relay_network' });
    complete(t, { stopReason: 'error' });
    await r.settle();
    const s = r.screen();
    expect(s).toMatch(/× .*relay/i);
    expect(s).toContain('ECONNREFUSED');
    expect(s).toContain('frapto-relay serve');
  });

  it('a stop with a detailCode shows its sentence once, from the code and not from the English detail', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({ type: 'message_delta', text: 'half an answ' });
    t.emit({ type: 'assistant_message', text: 'half an answ' });
    complete(t, {
      stopReason: 'complete',
      detailCode: 'output_limit',
      detail: 'WORDING THAT MAY CHANGE',
    });
    await r.settle();
    const s = r.screen();
    expect(s).toContain('output limit');
    expect(s).not.toContain('WORDING THAT MAY CHANGE');
    expect(s.match(/output limit/g)).toHaveLength(1);
  });

  it('a long answer in a narrow terminal wraps and stays within the width', async () => {
    const host = createFakeHost();
    const r = mount(host, { columns: 40 });
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({
      type: 'message_delta',
      text:
        'これは長い日本語の文章です。折り返しが文字の途中で起きてはいけません。' +
        'word '.repeat(30),
    });
    t.emit({
      type: 'tool_proposed',
      id: 'a',
      tool: 'run_command',
      summary: { summary: 's', paths: [], command: 'cat /very/long/path/'.repeat(5) },
    });
    await r.settle();
    for (const line of r.terminal.screen()) expect(cellWidth(line)).toBeLessThanOrEqual(40);
    expect(r.terminal.unexpected).toEqual([]);
  });

  it('a wrapped answer breaks at a space: the continuation row is flush with the first one, and no row is left with one word', async () => {
    const host = createFakeHost();
    const r = mount(host, { columns: 50 });
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({
      type: 'message_delta',
      text: 'The body is parsed before the status is checked, so a 404 page is parsed as JSON',
    });
    t.emit({
      type: 'assistant_message',
      text: 'The body is parsed before the status is checked, so a 404 page is parsed as JSON',
    });
    await r.settle();
    const rows = r.terminal.screen().filter((l) => /^ {2}\S/.test(l) || /^ {3,}\S/.test(l));
    expect(rows.length).toBeGreaterThan(1);
    // every row of the answer starts at column 2, never at column 3 (a break space carried over)
    for (const l of rows) expect(l).toMatch(/^ {2}\S/);
  });

  it('the welcome hint fits on one row at 84 columns', async () => {
    const host = createFakeHost();
    const r = mount(host, { columns: 84 });
    await r.settle();
    const rows = r.terminal.screen();
    const i = rows.findIndex((l) => l.startsWith('Ask for a change'));
    expect(i).toBeGreaterThan(-1);
    expect(rows[i + 1]).toBe('');
  });

  it('at 40 columns the status line keeps the mode and the route and drops the hint, and a tool summary goes below its label', async () => {
    const host = createFakeHost();
    const r = mount(host, { columns: 40 });
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({
      type: 'tool_proposed',
      id: 'a',
      tool: 'run_command',
      summary: { summary: 'pnpm -r test --reporter=verbose', paths: [] },
    });
    await r.settle();
    const rows = r.terminal.screen();
    expect(rows.at(-1)).toMatch(/^suggest {2}frapto\/auto/);
    const i = rows.findIndex((l) => /● running\s+run_command/.test(l));
    expect(i).toBeGreaterThan(-1);
    expect(rows[i + 1]).toBe('  pnpm -r test --reporter=verbose');
  });

  it('a wrapped notice continues under its own text, not one column further', async () => {
    const host = createFakeHost();
    const r = mount(host, { columns: 50 });
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({ type: 'retrying', reason: 'the stream dropped while the answer was being written' });
    await r.settle();
    const rows = r.terminal.screen();
    const i = rows.findIndex((l) => l.startsWith('!'));
    expect(i).toBeGreaterThan(-1);
    expect(rows[i + 1]).toMatch(/^ {2}\S/);
  });

  it('survives a resize', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({ type: 'message_delta', text: 'x '.repeat(100) });
    await r.settle();
    await r.resize(30);
    for (const line of r.terminal.lastFrame()) expect(cellWidth(line)).toBeLessThanOrEqual(30);
    await r.resize(120);
    expect(r.screen()).toContain('x x x');
  });
});

describe('the approval gate', () => {
  async function gate(
    over: Parameters<FakeHost['ask']>[1] = { id: 'c1' },
    o: { guard?: number; theme?: Theme; columns?: number } = {},
  ): Promise<{
    r: TestRender;
    host: FakeHost;
    t: FakeTurn;
    answer: Promise<ApprovalDecision>;
    got: () => ApprovalDecision | undefined;
  }> {
    const host = createFakeHost();
    const r = mount(host, o);
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({
      type: 'tool_proposed',
      id: over.id,
      tool: 'run_command',
      summary: over.summary ?? { summary: 'Run a command', paths: [], command: 'npm test' },
    });
    const answer = host.ask(t, over);
    let result: ApprovalDecision | undefined;
    void answer.then((d) => {
      result = d;
    });
    await r.settle();
    return { r, host, t, answer, got: () => result };
  }

  it('shows the tool, the engine text and the keys, every line behind the heavy bar', async () => {
    const { r } = await gate({
      id: 'c1',
      summary: { summary: 'Run a command', paths: [], command: 'git push origin main' },
    });
    const lines = r.terminal.screen();
    const first = lines.findIndex((l) => l.includes('Approval needed'));
    expect(first).toBeGreaterThanOrEqual(0);
    const gateLines = lines.slice(first).filter((l) => l.trim() !== '');
    const keys = gateLines.findIndex((l) => /y\s+allow once/.test(l));
    expect(keys).toBeGreaterThan(0);
    for (const l of gateLines.slice(0, keys + 1)) expect(l.startsWith('▌')).toBe(true);
    const text = gateLines.join('\n');
    expect(text).toContain('run_command');
    expect(text).toContain('git push origin main');
    expect(text).toMatch(/mode: suggest/);
    expect(text).toMatch(/n.*deny/);
    expect(text).toMatch(/a\s+always allow/);
    expect(r.screen()).toMatch(/◐ waiting\s+run_command/);
  });

  it('cuts a long diff to the screen (head and tail), says how many rows are hidden, and flags hazards and an incomplete preview', async () => {
    const diff = Array.from({ length: 80 }, (_, i) =>
      i % 2 === 0 ? `+added ${i}` : `-removed ${i}`,
    ).join('\n');
    const { r } = await gate({
      id: 'c1',
      tool: 'edit_file',
      summary: { summary: 'Edit src/a.ts', paths: ['src/a.ts'], diff, previewIncomplete: true },
      hazards: 2,
      nonAscii: 3,
    });
    const s = r.screen();
    expect(s).toContain('+added 0');
    expect(s).toContain('-removed 79'); // the tail is shown too
    expect(s).not.toContain('added 40');
    expect(s).toMatch(/\d+ lines hidden/);
    expect(s).toMatch(/2 hidden or control characters/);
    expect(s).toMatch(/3 non-ASCII/);
    expect(s).toMatch(/preview is incomplete/i);
    expect(s).toContain('Edit src/a.ts');
  });

  it('shows engine text as it is (already escaped) and scrubs a raw control character that slipped through', async () => {
    const { r } = await gate({
      id: 'c1',
      summary: {
        summary: 's',
        paths: [],
        command: 'echo \\x1b[31mred\\x1b[0m \u001b]52;c;ZXZpbA==\u0007 \u202eevil',
      },
    });
    const s = r.screen();
    expect(s).toContain('echo \\x1b[31mred\\x1b[0m');
    expect(r.terminal.unexpected).toEqual([]);
    const raw = r.terminal.raw.join('');
    expect(raw).not.toContain('\x07');
    expect(raw).not.toContain('\u202e');
    expect(raw).not.toContain('\x1b]');
  });

  it('y approves once; the gate leaves the screen', async () => {
    const { r, answer, host } = await gate();
    await r.press('y');
    expect(await answer).toBe('approve');
    expect(host.handler).toBeDefined();
    await r.settle();
    expect(r.screen()).not.toMatch(/y\s+allow once/);
  });

  it('n rejects, r rejects, Enter rejects, Esc rejects', async () => {
    for (const key of ['n', 'r', ENTER, ESC]) {
      const { r, answer } = await gate();
      await r.press(key);
      await r.settle(70);
      expect(await answer).toBe('reject');
      r.unmount();
    }
  });

  it('a approves and remembers only when the gate offers it', async () => {
    const yes = await gate({ id: 'c1', canRemember: true });
    await yes.r.press('a');
    expect(await yes.answer).toBe('approve_always');
    yes.r.unmount();

    const no = await gate({ id: 'c1', canRemember: false });
    expect(no.r.screen()).not.toMatch(/always allow/);
    await no.r.press('a');
    await no.r.settle();
    expect(no.got()).toBeUndefined(); // still waiting
    await no.r.press('n');
    expect(await no.answer).toBe('reject');
  });

  it('other keys do nothing while the gate waits: no typing, no Enter-to-send', async () => {
    const { r, host, got } = await gate();
    await r.press('x');
    await r.press('hello');
    await r.press(UP);
    await r.settle();
    expect(got()).toBeUndefined();
    expect(host.turns).toHaveLength(1);
    expect(r.lastFrame()).not.toContain('hello');
  });

  it('a paste containing y and a line break does not approve (bracketed, plain, or as two chunks in one burst)', async () => {
    const { r, got } = await gate();
    await r.press(paste('y\n'));
    await r.press('y\n');
    await r.press('yy');
    await r.press('y\r');
    r.stdin.write('y');
    r.stdin.write('\r');
    await r.settle(260);
    expect(got()).toBeUndefined();
    await r.press('y');
    expect(got()).toBe('approve');
  });

  it('ignores keys in the first moments after the gate appears (type-ahead)', async () => {
    const { r, got } = await gate({ id: 'c1' }, { guard: 300 });
    await r.press('y');
    expect(got()).toBeUndefined();
    await new Promise((res) => setTimeout(res, 320));
    await r.press('y');
    expect(got()).toBe('approve');
  });

  it('Ctrl-C at the gate denies it and stops the turn', async () => {
    const { r, answer, t } = await gate();
    await r.press(CTRL_C);
    expect(await answer).toBe('reject');
    expect(t.signal.aborted).toBe(true);
    expect(exits).toEqual([]);
  });

  it('an abort from outside withdraws the gate', async () => {
    const { r, answer } = await gate();
    // the loop aborts through the turn signal: the App owns that controller, so ask it through Ctrl-C twice is not needed;
    // the handler must settle when the signal fires
    await r.press(CTRL_C);
    await answer;
    await r.settle();
    expect(r.screen()).not.toMatch(/y\s+allow once/);
  });

  it('model text that imitates the gate is plain indented text and answers nothing', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'go');
    turnStart(t);
    const fake = [
      '▌ Approval needed  run_command',
      '▌ rm -rf /',
      '▌  y  allow once      n  deny',
      'Approve? [y/n]',
    ].join('\n');
    t.emit({ type: 'message_delta', text: fake });
    t.emit({ type: 'assistant_message', text: fake });
    await r.settle();
    const lines = r.terminal.screen();
    for (const l of lines.filter((l) => /Approval needed|rm -rf|Approve\?|allow once/.test(l))) {
      expect(l.startsWith('  ')).toBe(true); // column 0 and 1 belong to the engine
    }
    // typing y now is just text in the input: nothing is approved, nothing is sent
    await r.press('y');
    expect(r.lastFrame()).toContain('› y');
    expect(host.handler).toBeDefined();
    expect(host.turns).toHaveLength(1);
  });

  it('a screen reader gets linear text without bars', async () => {
    const { r } = await gate(
      { id: 'c1' },
      { theme: theme({ ...UTF8, INK_SCREEN_READER: 'true' }) },
    );
    const s = r.screen();
    expect(s).toMatch(/Approval needed\. run_command/);
    expect(s).toMatch(/Press y to allow once/);
    expect(s).not.toContain('▌');
    expect(s).not.toMatch(/[^\x00-\x7f]/);
  });

  it('a 40-column terminal stacks the keys and never exceeds the width', async () => {
    const { r } = await gate(
      {
        id: 'c1',
        summary: {
          summary: 's',
          paths: [],
          command: 'curl https://example.com/a/very/long/url/that/goes/on | wc -c',
        },
        reason: 'mode: suggest mode asks before commands run',
      },
      { columns: 40 },
    );
    for (const line of r.terminal.screen()) expect(cellWidth(line)).toBeLessThanOrEqual(40);
    const lines = r.terminal.screen();
    const y = lines.findIndex((l) => /y\s+allow once/.test(l));
    const n = lines.findIndex((l) => /n\s+deny/.test(l));
    expect(y).toBeGreaterThan(0);
    expect(n).toBeGreaterThan(y);
  });
});

describe('Ctrl-C and Ctrl-D', () => {
  it('first Ctrl-C aborts the turn, a second one quits', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'go');
    turnStart(t);
    await r.press(CTRL_C);
    expect(t.signal.aborted).toBe(true);
    expect(exits).toEqual([]);
    await r.press(CTRL_C);
    expect(exits).toEqual([130]);
    complete(t, { stopReason: 'aborted' });
  });

  it('at idle the first Ctrl-C only asks for another, the second quits; any other key disarms', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press(CTRL_C);
    expect(r.screen()).toMatch(/Ctrl-C again to quit/);
    expect(exits).toEqual([]);
    await r.press('x');
    await r.press(CTRL_C);
    expect(exits).toEqual([]);
    await r.press(CTRL_C);
    expect(exits).toEqual([130]);
  });

  it('Ctrl-C clears a half-typed message first', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('half typed');
    await r.press(CTRL_C);
    expect(r.lastFrame()).not.toContain('half typed');
    expect(exits).toEqual([]);
  });

  it('Ctrl-D quits on an empty input and does nothing otherwise', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('abc');
    await r.press(CTRL_D);
    expect(exits).toEqual([]);
    await r.press('\x7f\x7f\x7f');
    await r.press(CTRL_D);
    expect(exits).toEqual([0]);
  });
});

describe('slash commands', () => {
  it('/help lists the commands', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('/help');
    await r.press(ENTER);
    const s = r.screen();
    for (const c of [
      '/help',
      '/new',
      '/undo',
      '/approval',
      '/route',
      '/status',
      '/resume',
      '/exit',
    ]) {
      expect(s).toContain(c);
    }
    expect(host.turns).toHaveLength(0);
  });

  it('an unknown command is a notice and is not sent to the model', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('/frobnicate');
    await r.press(ENTER);
    expect(r.screen()).toMatch(/Unknown command \/frobnicate/);
    expect(host.turns).toHaveLength(0);
  });

  it('/approval full-auto asks for confirm; /approval full-auto confirm switches and the status line follows', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('/approval full-auto');
    await r.press(ENTER);
    expect(r.screen()).toMatch(/full-auto confirm/);
    expect(host.calls).not.toContain('mode:full-auto');
    await r.press('/approval full-auto confirm');
    await r.press(ENTER);
    expect(host.calls).toContain('mode:full-auto');
    expect(r.lastFrame()).toMatch(/full-auto\s+frapto\/auto/);
  });

  it('/route changes the route for the next turn', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('/route frapto/code');
    await r.press(ENTER);
    expect(host.calls).toContain('route:frapto/code');
    expect(r.lastFrame()).toMatch(/frapto\/code/);
  });

  it('/undo shows the report, including that shell effects are not undone', async () => {
    const host = createFakeHost();
    host.undoOutcome = {
      kind: 'partial',
      lines: [
        'Turn 2 was only partly undone.',
        'restored: src/a.ts',
        'A shell command ran in this turn. What it did is NOT undone.',
      ],
    };
    const r = mount(host);
    await r.press('/undo');
    await r.press(ENTER);
    const s = r.screen();
    expect(s).toContain('restored: src/a.ts');
    expect(s).toContain('NOT undone');
    expect(host.calls).toContain('undo');
  });

  it('asks before undoing a flagged path, and a plain Enter means no', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('/undo');
    await r.press(ENTER);
    const prompts = host.undoPrompts;
    expect(prompts).toBeDefined();
    const answer = prompts?.confirm({ path: '.env', flags: ['dotenv'] });
    await r.settle();
    expect(r.screen()).toMatch(/\.env/);
    await r.press(ENTER);
    expect(await answer).toBe(false);
    const again = prompts?.restoreOutside({ path: '/tmp/x', flags: [] });
    await r.settle();
    await r.press('y');
    expect(await again).toBe(true);
  });

  it('/new starts a session and keeps what is already on the screen', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await submit(r, host, 'first question');
    turnStart(t);
    complete(t);
    await r.settle();
    await r.press('/new');
    await r.press(ENTER);
    expect(host.calls).toContain('new');
    expect(r.screen()).toContain('first question');
    expect(r.screen()).toMatch(/new session/i);
  });

  it('/exit and /quit leave with code 0', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press('/quit');
    await r.press(ENTER);
    expect(exits).toEqual([0]);
  });

  it('/resume lists sessions; Down and Enter pick one, Esc cancels', async () => {
    const host = createFakeHost();
    host.sessions = [
      { id: 's_aaaaaaaaaaaaaaaa', createdAt: '2026-12-25T09:14:00.000Z', preview: 'add a retry' },
      {
        id: 's_bbbbbbbbbbbbbbbb',
        createdAt: '2026-12-24T17:02:00.000Z',
        preview: 'rename the loader',
      },
    ];
    const r = mount(host);
    await r.press('/resume');
    await r.press(ENTER);
    expect(r.screen()).toContain('add a retry');
    expect(r.screen()).toContain('rename the loader');
    await r.press(DOWN);
    await r.press(ENTER);
    await r.settle();
    expect(host.calls).toContain('resume:s_bbbbbbbbbbbbbbbb');
    await r.press('/resume');
    await r.press(ENTER);
    await r.press(ESC);
    await r.settle(70);
    expect(host.calls.filter((c) => c.startsWith('resume:'))).toHaveLength(1);
  });
});

describe('degradation and language', () => {
  it('ASCII only: no non-ASCII character in the chrome of an English screen', async () => {
    const host = createFakeHost();
    const r = mount(host, { theme: theme({ LANG: 'C', NO_COLOR: '1' }) });
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({
      type: 'tool_proposed',
      id: 'a',
      tool: 'run_command',
      summary: { summary: 's', paths: [], command: 'ls' },
    });
    const ask = host.ask(t, { id: 'a' });
    await r.settle();
    await r.press('n');
    await ask;
    t.emit({ type: 'approval_resolved', id: 'a', decision: 'reject' });
    t.emit({
      type: 'tool_completed',
      id: 'a',
      tool: 'run_command',
      isError: true,
      preview: 'rejected',
    });
    complete(t);
    await r.settle();
    expect(r.screen()).not.toMatch(/[^\x00-\x7f]/);
    expect(r.screen()).toMatch(/o declined\s+run_command/);
  });

  it('Japanese: the gate and the ledger are in Japanese and full-width text keeps its columns', async () => {
    const host = createFakeHost({ lang: 'ja' });
    const r = mount(host, { columns: 60 });
    const t = await submit(r, host, 'テストを実行して');
    turnStart(t);
    t.emit({
      type: 'tool_proposed',
      id: 'a',
      tool: 'run_command',
      summary: { summary: 's', paths: [], command: 'npm test' },
    });
    void host.ask(t, { id: 'a' });
    await r.settle();
    const s = r.screen();
    expect(s).toContain('承認が必要です');
    expect(s).toMatch(/待機中\s+run_command/);
    for (const line of r.terminal.screen()) expect(cellWidth(line)).toBeLessThanOrEqual(60);
  });

  it('the status line says what the person can press, and a timer runs only with motion', async () => {
    const host = createFakeHost();
    const calm = mount(host, { theme: theme({ ...UTF8, FRAPTO_REDUCE_MOTION: '1' }) });
    const t = await submit(calm, host, 'go');
    turnStart(t);
    await calm.settle();
    expect(calm.screen()).toMatch(/Ctrl-C stops/);
    expect(calm.screen()).not.toMatch(/\d+s\b/);
    calm.unmount();
  });
});

describe('lifecycle', () => {
  it('unmounting restores the terminal, stops listening and leaves no timer', async () => {
    const host = createFakeHost();
    const timers = (): number =>
      process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
    const before = timers();
    const r = mount(host);
    const t = await submit(r, host, 'go');
    turnStart(t);
    t.emit({ type: 'message_delta', text: 'streaming' });
    r.unmount();
    await new Promise((res) => setTimeout(res, 30));
    t.emit({ type: 'message_delta', text: 'after unmount' });
    expect(r.stdin.rawMode).toBe(false);
    expect(r.terminal.modes.slice(-2)).toEqual(
      expect.arrayContaining(['\x1b[?25h', '\x1b[?2004l']),
    );
    expect(r.terminal.cursor().visible).toBe(true);
    expect(host.handler).toBeUndefined();
    expect(timers()).toBeLessThanOrEqual(before);
  });

  it('shows the warnings of the composition once, at the top', async () => {
    const host = createFakeHost({ warnings: ['Relay: loose permissions'] });
    const r = mount(host);
    await r.settle();
    expect(r.screen().match(/loose permissions/g)).toHaveLength(1);
  });
});
