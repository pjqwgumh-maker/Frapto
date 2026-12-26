// SPDX-License-Identifier: Apache-2.0
//
// The agent task end to end: the built bundle -> the REAL relay -> a fake upstream that plays the model.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  call,
  chats,
  disposeAll,
  messagesOf,
  say,
  startStack,
  toolResults,
  type Stack,
} from './helpers.ts';

afterEach(disposeAll);

const BUGGY = `export function sum(xs) {
  let total = 1;
  for (const x of xs) total += x;
  return total;
}
`;
const TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum } from './sum.js';
test('sum adds numbers', () => assert.equal(sum([1, 2, 3]), 6));
`;
const project = (s: Stack): string =>
  s.workspace({ 'sum.js': BUGGY, 'sum.test.js': TEST, 'package.json': '{"type":"module"}\n' });

const sessionFiles = (s: Stack): string[] => {
  const root = join(s.fraptoHome, 'data', 'sessions');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) =>
    f.endsWith('.jsonl'),
  );
};

describe('frapto -p against the real relay', () => {
  it('answers a plain question: stdout is the answer and nothing else', async () => {
    const s = await startStack();
    s.up.script([say('The answer is 4.')]);
    const r = await s.run(['-p', 'what is 2+2?'], { cwd: s.workspace({ 'a.txt': 'x' }) });
    expect(r).toMatchObject({ code: 0, signal: null, stdout: 'The answer is 4.\n', stderr: '' });
    const [req] = chats(s.up);
    expect(req?.body).toMatchObject({ model: 'm', stream: true });
    expect(messagesOf(req!).at(-1)).toEqual({ role: 'user', content: 'what is 2+2?' });
    // the relay, not the CLI, talks to the provider: the upstream saw the provider key, never the relay token
    expect(req?.headers['authorization']).toBe(`Bearer ${s.providerKey}`);
  });

  it('read -> edit -> run_command -> final answer through the real relay', async () => {
    const s = await startStack();
    const cwd = project(s);
    s.up.script([
      call('read_file', { path: 'sum.js' }),
      call('edit_file', {
        path: 'sum.js',
        old_string: 'let total = 1;',
        new_string: 'let total = 0;',
      }),
      call('run_command', { command: 'node --test' }),
      say('Fixed: the sum started at 1, it starts at 0 now. The test passes.', {
        usage: { prompt: 900, completion: 20 },
      }),
    ]);
    const r = await s.run(
      ['-p', '--approval', 'full-auto', '--output-format', 'json', 'fix the sum bug'],
      { cwd },
    );
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc).toMatchObject({
      version: 1,
      result: 'Fixed: the sum started at 1, it starts at 0 now. The test passes.',
      stop_reason: 'complete',
      turns: 4,
      tool_calls: { read_file: 1, edit_file: 1, run_command: 1 },
      denied_count: 0,
      relay: { route: 'main', target: 'up/m' },
      errors: [],
    });
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toContain('let total = 0;');

    // four model calls; every tool result went back inside the untrusted-data wrapper
    const reqs = chats(s.up);
    expect(reqs).toHaveLength(4);
    for (const q of reqs) {
      const tools = (q.body as { tools: { function: { name: string } }[] }).tools;
      expect(tools.map((t) => t.function.name)).toEqual(
        expect.arrayContaining(['read_file', 'edit_file', 'run_command', 'grep']),
      );
    }
    const last = toolResults(reqs[3]!);
    expect(last).toHaveLength(3);
    for (const t of last) {
      const m = /^\[tool_result name=\w+ id=\S+ status=ok boundary=([0-9a-f]{16}) /.exec(t);
      expect(m, t).not.toBeNull();
      expect(t.endsWith(`\n[end boundary=${m![1]}]`)).toBe(true);
    }
    expect(last[2]).toContain('# pass 1'); // the test run really passed

    // the work was recorded: one session file, checkpoints for the edit
    expect(sessionFiles(s)).toHaveLength(1);
    const checkpoints = join(s.fraptoHome, 'data', 'checkpoints');
    expect(readdirSync(checkpoints, { recursive: true }).length).toBeGreaterThan(0);
    const audit = readFileSync(join(s.fraptoHome, 'data', 'audit.log'), 'utf8');
    expect(audit).toContain('edit_file');
  });

  it('a tool loop with grep, list_dir and glob; an edit and a command are denied in -p and the model is told', async () => {
    const s = await startStack();
    const cwd = project(s);
    s.up.script([
      call('grep', { pattern: 'total', path: '.' }),
      call('list_dir', {}),
      call('glob', { pattern: '**/*.js' }),
      call('edit_file', { path: 'sum.js', old_string: 'total = 1', new_string: 'total = 0' }),
      call('run_command', { command: 'touch created-by-model' }),
      say('I could not change anything: both the edit and the command were refused.'),
    ]);
    const r = await s.run(['-p', '--output-format', 'json', 'fix it'], { cwd });
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout) as {
      denied_count: number;
      tool_calls: Record<string, number>;
    };
    expect(doc.denied_count).toBe(2);
    expect(doc.tool_calls).toMatchObject({ grep: 1, list_dir: 1, glob: 1 });
    // nothing changed
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    expect(existsSync(join(cwd, 'created-by-model'))).toBe(false);
    const results = toolResults(chats(s.up).at(-1)!);
    expect(results).toHaveLength(5);
    expect(results[0]).toContain('sum.js:2:'); // grep found the line
    expect(results[1]).toContain('sum.test.js');
    expect(results[2]).toContain('sum.js');
    expect(results[3]).toMatch(/status=error/);
    expect(results[4]).toMatch(/status=error/);
    expect(r.stderr).toMatch(/denied/i);
  });

  it('streams text that arrives in tiny fragments, split in the middle of multibyte characters', async () => {
    const s = await startStack();
    const text = 'こんにちは、世界。🙂 emoji and 日本語 text, streamed in pieces of 3 bytes.';
    s.up.script([say(text, { chunks: 9, fragment: 3 })]);
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r).toMatchObject({ code: 0, stdout: `${text}\n`, stderr: '' });
  });

  it('assembles a tool call whose arguments arrive one byte at a time', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'note.txt': 'fragmented tool arguments work\n' });
    s.up.script([call('read_file', { path: 'note.txt' }, { fragment: 1 }), say('Read it.')]);
    const r = await s.run(['-p', 'read note.txt'], { cwd });
    expect(r).toMatchObject({ code: 0, stdout: 'Read it.\n' });
    expect(toolResults(chats(s.up)[1]!)[0]).toContain('fragmented tool arguments work');
  });

  it('prints a final answer of 300 KB through a slow pipe without losing a byte', async () => {
    const s = await startStack();
    const line = 'The quick brown fox jumps over the lazy dog 0123456789.';
    const answer = Array.from({ length: 5500 }, (_, i) => `${i} ${line}`).join('\n');
    expect(answer.length).toBeGreaterThan(300_000);
    s.up.script([say(answer, { chunks: 40 })]);
    const r = await s.run(['-p', 'say a lot'], { cwd: s.workspace(), delayReadMs: 1500 });
    expect(r.code).toBe(0);
    // the answer is printed whole (process.exit would have cut a pipe that was still full)
    expect(r.stdoutBytes).toBe(Buffer.byteLength(`${answer}\n`));
    expect(r.stdout).toBe(`${answer}\n`);
  });

  it('a reader that leaves early (EPIPE) ends the program quickly, quietly and without a crash report', async () => {
    const s = await startStack();
    const answer = Array.from({ length: 3000 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    s.up.script([say(answer, { chunks: 30 })]);
    const t0 = Date.now();
    const r = await s.run(['-p', 'say a lot'], { cwd: s.workspace(), closeStdoutAfterBytes: 2000 });
    expect(Date.now() - t0).toBeLessThan(20_000);
    // the task itself succeeded: the reader's leaving is not an error (documented in docs/cli.md), and not SIGPIPE (141)
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(r.stderr).not.toMatch(/at \S+ \(|node:internal|Unhandled|Uncaught/);
    expect(r.stderr).not.toContain(s.relay.token);
  });

  it('reads the prompt from standard input', async () => {
    const s = await startStack();
    s.up.script([say('from stdin')]);
    const r = await s.run(['-p'], {
      cwd: s.workspace(),
      stdin: 'what does this project do?\nbe brief\n',
    });
    expect(r).toMatchObject({ code: 0, stdout: 'from stdin\n' });
    expect(messagesOf(chats(s.up)[0]!).at(-1)).toEqual({
      role: 'user',
      content: 'what does this project do?\nbe brief\n',
    });
  });

  it('--no-session saves nothing: no session file, no checkpoints', async () => {
    const s = await startStack();
    const cwd = project(s);
    s.up.script([
      call('edit_file', { path: 'sum.js', old_string: 'total = 1', new_string: 'total = 0' }),
      say('done'),
    ]);
    const r = await s.run(['-p', '--no-session', '--approval', 'auto-edit', 'fix'], { cwd });
    expect(r.code).toBe(0);
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toContain('total = 0');
    expect(sessionFiles(s)).toEqual([]);
    expect(existsSync(join(s.fraptoHome, 'data', 'checkpoints'))).toBe(false);
  });
});
