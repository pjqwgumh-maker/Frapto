// SPDX-License-Identifier: Apache-2.0
//
// Context compaction end to end, against the REAL relay and the built bundle: `/compact` on a real pseudo terminal, and
// `frapto -p` that compacts by itself in the middle of a run (JSON still version 1, stdout nothing but the document).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  call,
  chats,
  cliStateScan,
  disposeAll,
  messagesOf,
  say,
  startStack,
  type Stack,
} from './helpers.ts';
import { spawnPty } from './pty.ts';

afterEach(disposeAll);

const MARK = 'ZEBRA-QUINCE-4711';
const SUMMARY = [
  `Goal: read the big file three times (${MARK}).`,
  'State: three reads are done.',
  'Decisions: none yet.',
  'Open items: a last answer.',
].join('\n');

// A 20000-token window, compaction from 70%, the newest 3000 tokens are kept (see modes/print.test.ts)
const SMALL = (extra = ''): string =>
  `[context]\nwindow_tokens = 20000\ntrigger_ratio = 0.7\nsummary_max_tokens = 300\nkeep_recent_tokens = 3000\n${extra}`;

const writeCliToml = (s: Stack, text: string): void => {
  mkdirSync(join(s.fraptoHome, 'config'), { recursive: true });
  writeFileSync(join(s.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
};
const BIG = 'lorem ipsum dolor sit amet\n'.repeat(520);
const read = (prompt?: number) =>
  call(
    'read_file',
    { path: 'big.txt' },
    prompt === undefined ? {} : { usage: { prompt, completion: 10 } },
  );

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('compaction against the real relay', () => {
  it('-p compacts in the middle of a run: json stays version 1 with compactions and summarizer_usage, stdout is only the document', async () => {
    const s = await startStack();
    writeCliToml(s, SMALL());
    s.up.script([
      read(5000),
      read(8000),
      read(12_000),
      say(SUMMARY, { usage: { prompt: 900, completion: 120 } }),
      say('all done', { usage: { prompt: 4000, completion: 5 } }),
    ]);
    const r = await s.run(['-p', 'read it three times', '--output-format', 'json', '--verbose'], {
      cwd: s.workspace({ 'big.txt': BIG }),
    });
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>; // stdout is one JSON document and nothing else
    expect(doc).toMatchObject({
      version: 1,
      result: 'all done',
      stop_reason: 'complete',
      compactions: 1,
      elisions: 0,
      summarizer_usage: { prompt_tokens: 900, completion_tokens: 120, estimated: false },
    });
    // the verbose line is on standard error, with numbers only
    expect(r.stderr).toMatch(/\[compaction\] summary \d+ -> \d+ tokens/);
    expect(r.stderr).not.toContain(MARK);
    expect(r.stdout).not.toContain(MARK);
    // the summariser got no tools; the model after it saw the summary, fenced, and not the old reads
    const reqs = chats(s.up);
    expect(reqs).toHaveLength(5);
    expect((reqs[3]!.body as { tools?: unknown }).tools).toBeUndefined();
    const last = JSON.stringify(messagesOf(reqs[4]!));
    expect(last).toContain(MARK);
    expect(messagesOf(reqs[4]!).filter((m) => m.role === 'tool').length).toBeLessThan(3);
    // nothing of the relay's secrets anywhere
    expect(cliStateScan(s, s.needles()).hits).toEqual([]);
    expect(r.stdout + r.stderr).not.toContain(s.relay.token);
  });

  it('-p with auto_compact = false never calls the summariser', async () => {
    const s = await startStack();
    writeCliToml(s, SMALL('auto_compact = false\n'));
    s.up.script([
      read(5000),
      read(8000),
      read(12_000),
      say('all done', { usage: { prompt: 4000, completion: 5 } }),
    ]);
    const r = await s.run(['-p', 'read it three times', '--output-format', 'json'], {
      cwd: s.workspace({ 'big.txt': BIG }),
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ compactions: 0, result: 'all done' });
    expect(chats(s.up)).toHaveLength(4);
  });

  it("-p warns by name (never by value) when the summarizer route is not one of the relay's", async () => {
    const s = await startStack();
    writeCliToml(s, '[context]\nsummarizer_route = "no-such-route"\n');
    s.up.script([say('fine')]);
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('fine\n');
    expect(r.stderr).toMatch(/summarizer_route/);
    expect(r.stderr).toContain('no-such-route');
    expect(r.stderr).not.toContain(s.relay.token);
  });

  it('-p does not warn for a route the relay has', async () => {
    const s = await startStack();
    writeCliToml(s, '[context]\nsummarizer_route = "main"\n');
    s.up.script([say('fine')]);
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r).toMatchObject({ code: 0, stdout: 'fine\n', stderr: '' });
  });

  it('/compact on a real terminal: a line with sizes, no summary text on the screen, the next request carries the summary', async () => {
    const s = await startStack();
    writeCliToml(s, SMALL('auto_compact = false\n'));
    const cwd = s.workspace({ 'big.txt': BIG });
    s.up.script([read(), read(), read(), say('Read it three times.')]);
    const p = await spawnPty([], { cwd, env: s.env() });
    await p.until((x) => x.includes('frapto'), 'the welcome');
    await p.ready();
    await p.write('read the big file');
    await p.write('\r');
    // the approval mode asks nothing for a read
    await p.until((x) => x.includes('Read it three times.'), 'the answer');
    await p.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');

    s.up.script([say(SUMMARY, { usage: { prompt: 9000, completion: 100 } })]);
    await p.write('/compact keep every file name');
    await p.write('\r');
    await p.until(
      (x) => /compacted \d+(\.\d)?k? (→|->) \d+(\.\d)?k? tokens/.test(x),
      'the result line',
    );
    const screen = p.screen();
    expect(screen).not.toContain(MARK); // the summary body is never printed
    expect(screen).not.toContain('State: three reads');
    const summariser = chats(s.up).at(-1)!;
    expect((summariser.body as { tools?: unknown }).tools).toBeUndefined();
    // the focus went to the summariser as the user's words, not into its system prompt
    const msgs = messagesOf(summariser);
    expect(JSON.stringify(msgs.filter((m) => m.role === 'system'))).not.toContain(
      'keep every file name',
    );
    expect(JSON.stringify(msgs.filter((m) => m.role === 'user'))).toContain('keep every file name');

    // the next turn is built on the summary
    s.up.script([say('Carrying on.')]);
    await p.write('and now?');
    await p.write('\r');
    await p.until((x) => x.includes('Carrying on.'), 'the next answer');
    expect(JSON.stringify(messagesOf(chats(s.up).at(-1)!))).toContain(MARK);

    await p.write('\x04');
    expect((await p.exit).code).toBe(0);
    await sleep(0);
  });

  it('/compact with nothing to summarise says so and calls no model', async () => {
    const s = await startStack();
    writeCliToml(s, SMALL());
    const p = await spawnPty([], { cwd: s.workspace(), env: s.env() });
    await p.until((x) => x.includes('frapto'), 'the welcome');
    await p.ready();
    await p.write('/compact');
    await p.write('\r');
    await p.until((x) => /nothing to compact/i.test(x), 'the notice');
    expect(chats(s.up)).toHaveLength(0);
    await p.write('\x04');
    expect((await p.exit).code).toBe(0);
  });
});
