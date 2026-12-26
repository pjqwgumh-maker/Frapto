// SPDX-License-Identifier: Apache-2.0
//
// The exit-code table of `frapto -p` (docs/cli.md, `frapto --help`): 0 done, 1 failed, 2 usage or configuration,
// 3 no usable relay, 4 a limit, 128+n a signal (signals.e2e.test.ts).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { call, chats, disposeAll, say, startStack, type Stack } from './helpers.ts';

afterEach(disposeAll);

const writeCliToml = (s: Stack, text: string): void => {
  mkdirSync(join(s.fraptoHome, 'config'), { recursive: true });
  writeFileSync(join(s.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
};

describe('exit codes', () => {
  it('0: the task is done', async () => {
    const s = await startStack();
    s.up.script([say('fine')]);
    expect((await s.run(['-p', 'hi'], { cwd: s.workspace() })).code).toBe(0);
  });

  it('0: a refused tool call is not a failure (the model was told and went on)', async () => {
    const s = await startStack();
    s.up.script([call('run_command', { command: 'touch x' }), say('could not')]);
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(0);
  });

  it('1: the provider rejects the request', async () => {
    const s = await startStack();
    s.up.script([
      { kind: 'http_error', status: 400, body: { error: { message: 'no good', type: 'x' } } },
    ]);
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('no good');
    expect(r.stdout).toBe('');
  });

  it('1: the answer was withheld by the provider content filter', async () => {
    const s = await startStack();
    s.up.script([
      {
        kind: 'raw',
        events: [
          { choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'content_filter' }] },
        ],
        done: true,
      },
    ]);
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(1);
  });

  it.each([
    ['an unknown option', ['-p', '--bogus', 'hi']],
    ['a bad approval mode', ['-p', '--approval', 'yolo', 'hi']],
    ['a bad output format', ['-p', '--output-format', 'xml', 'hi']],
    ['--max-tool-calls out of range', ['-p', '--max-tool-calls', '999', 'hi']],
    ['a session that does not exist', ['-p', '--resume', 's_doesnotexist0000', 'hi']],
    ['an option that looks like a secret', ['-p', '--token=hunter2-not-a-real-secret', 'hi']],
  ])('2: %s (nothing runs, nothing reaches the relay)', async (_name, args) => {
    const s = await startStack();
    const r = await s.run(args, { cwd: s.workspace() });
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).not.toContain('hunter2');
    expect(chats(s.up)).toHaveLength(0);
  });

  it('2: an unknown key in cli.toml, a secret in cli.toml (never echoed), a relative FRAPTO_HOME', async () => {
    const s = await startStack();
    writeCliToml(s, 'surprise = 1\n');
    let r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(2);
    writeCliToml(s, 'token = "frl_this-must-not-be-echoed-anywhere-0000000000"\n');
    r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(2);
    expect(r.stderr).not.toContain('this-must-not-be-echoed');
    writeCliToml(s, '');
    r = await s.run(['-p', 'hi'], { cwd: s.workspace(), env: { FRAPTO_HOME: 'relative/home' } });
    expect(r.code).toBe(2);
    expect(chats(s.up)).toHaveLength(0);
  });

  it('3: no relay (see relay-down.e2e.test.ts for the variants)', async () => {
    const s = await startStack();
    await s.relay.kill();
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(3);
  });

  it('4: the tool-call limit stops a model that never stops asking', async () => {
    const s = await startStack();
    s.up.script([call('list_dir', {}, { text: 'STILL WORKING' })]); // the last reply repeats: the model asks for ever
    const r = await s.run(['-p', '--max-tool-calls', '3', 'loop'], { cwd: s.workspace() });
    expect(r.code).toBe(4);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/limit|tool calls/i);
    expect(chats(s.up).length).toBeLessThanOrEqual(5);
  });

  it('4: the model ran out of output room (finish_reason length): the cut-off text is printed, the code says it is not whole', async () => {
    const s = await startStack();
    s.up.script([
      {
        kind: 'raw',
        events: [
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'half of an ans' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
        ],
        done: true,
      },
    ]);
    const r = await s.run(['-p', '--output-format', 'json', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.stdout)).toMatchObject({ stop_reason: 'length' });
  });

  it('4: the session token budget (cli.toml [limits]) ends the run', async () => {
    const s = await startStack();
    writeCliToml(s, '[limits]\nmax_total_tokens = 1000\n');
    s.up.script([
      call('list_dir', {}, { text: 'HALF A PLAN', usage: { prompt: 900, completion: 300 } }),
    ]);
    const r = await s.run(['-p', 'loop'], { cwd: s.workspace() });
    expect(r.code).toBe(4);
    expect(chats(s.up).length).toBeLessThanOrEqual(2);
    // a run that was stopped has no answer: what the model said on the way is not printed as one
    expect(r.stdout).toBe('');
    expect(r.stderr).not.toContain('HALF A PLAN');
  });
});
