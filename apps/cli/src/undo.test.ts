// SPDX-License-Identifier: Apache-2.0
import {
  estimateTokens,
  isSummaryMessage,
  loadSession,
  parseSummaryMessage,
  runTurn,
  type AgentEvent,
  type Approver,
  type LoadedSession,
  type SessionRecord,
} from '@frapto/agent-core';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose, MAX_HISTORY_TOKENS, type Runtime } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';
import { runUndo } from './undo.ts';

const approveAll: Approver = { request: () => Promise.resolve('approve') };
let h: Harness;
const live: Runtime[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  for (const rt of live.splice(0)) rt.dispose();
  await h.cleanup();
});

async function build(
  over: Parameters<Harness['args']>[0] = {},
  approver: Approver = approveAll,
): Promise<Runtime> {
  const rt = await compose({
    args: h.args({ approval: 'full-auto', ...over }),
    env: h.env,
    cwd: h.workspace,
    version: '1',
    approver,
    home: h.userHome,
  });
  live.push(rt);
  return rt;
}
const turn = async (rt: Runtime, text = 'go'): Promise<AgentEvent[]> => {
  const ev: AgentEvent[] = [];
  await runTurn(rt.deps, rt.state, text, new AbortController().signal, (e) => ev.push(e));
  return ev;
};
const writes = (name: string, content = 'new'): void =>
  h.relay.script([
    { kind: 'tool_calls', calls: [{ name: 'write_file', args: { path: name, content } }] },
    { kind: 'text', text: 'done' },
  ]);
const sessionText = (rt: Runtime): string => {
  const dir = join(rt.dirs.data, 'sessions');
  return readdirSync(dir)
    .flatMap((p) =>
      readdirSync(join(dir, p))
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => readFileSync(join(dir, p, f), 'utf8')),
    )
    .join('\n');
};

describe('runUndo', () => {
  it('removes a file the turn created, says "undone", and records the undo in the session', async () => {
    const rt = await build();
    writes('new.txt');
    await turn(rt);
    expect(existsSync(join(h.workspace, 'new.txt'))).toBe(true);
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('undone');
    expect(existsSync(join(h.workspace, 'new.txt'))).toBe(false);
    expect(r.lines.join('\n')).toMatch(/new\.txt/);
    expect(sessionText(rt)).toMatch(/"type":"undo"/);
    // the same turn is not offered twice
    expect((await runUndo(rt, {})).kind).toBe('nothing');
  });

  it('restores the earlier content of a file it changed', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'old');
    const rt = await build();
    writes('a.txt', 'new');
    await turn(rt);
    expect(readFileSync(join(h.workspace, 'a.txt'), 'utf8')).toBe('new');
    expect((await runUndo(rt, {})).kind).toBe('undone');
    expect(readFileSync(join(h.workspace, 'a.txt'), 'utf8')).toBe('old');
  });

  it('a file the user edited since is a conflict: not "undone", nothing recorded; force overrides', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'old');
    const rt = await build();
    writes('a.txt', 'new');
    await turn(rt);
    writeFileSync(join(h.workspace, 'a.txt'), 'the user changed this');
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('partial');
    expect(r.lines.join('\n')).toMatch(/a\.txt/);
    expect(r.lines.join('\n')).not.toMatch(/^Undid turn/m);
    expect(readFileSync(join(h.workspace, 'a.txt'), 'utf8')).toBe('the user changed this');
    expect(sessionText(rt)).not.toMatch(/"type":"undo"/);
    const forced = await runUndo(rt, { force: true });
    expect(forced.kind).toBe('undone');
    expect(readFileSync(join(h.workspace, 'a.txt'), 'utf8')).toBe('old');
  });

  it('a shell command in the turn means it is NOT fully undone, and the user is told', async () => {
    const rt = await build();
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          { name: 'write_file', args: { path: 'n.txt', content: 'x' } },
          { name: 'run_command', args: { command: 'echo hi' } },
        ],
      },
      { kind: 'text', text: 'done' },
    ]);
    await turn(rt);
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('partial');
    expect(r.lines.join('\n')).toMatch(/command/i);
    expect(existsSync(join(h.workspace, 'n.txt'))).toBe(false); // what could be undone was
  });

  it('a .env path is not touched without a go-ahead: confirm is never defaulted', async () => {
    writeFileSync(join(h.workspace, '.env'), 'A=1');
    const rt = await build();
    writes('.env', 'A=2');
    await turn(rt);
    const refused = await runUndo(rt, {});
    expect(refused.kind).toBe('partial');
    expect(readFileSync(join(h.workspace, '.env'), 'utf8')).toBe('A=2');
    const asked: string[] = [];
    const ok = await runUndo(rt, { confirm: (req) => (asked.push(req.path), true) });
    expect(asked).toEqual(['.env']);
    expect(ok.kind).toBe('undone');
    expect(readFileSync(join(h.workspace, '.env'), 'utf8')).toBe('A=1');
  });

  it('with --no-session there is no undo, and it says so', async () => {
    const rt = await build({ noSession: true });
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('disabled');
    expect(r.lines.join('\n')).toMatch(/no-session|not available|disabled/i);
  });

  it('with nothing to undo it says so', async () => {
    const rt = await build();
    expect((await runUndo(rt, {})).kind).toBe('nothing');
  });

  it('refuses while a turn is running and changes nothing', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const reached = new Promise<void>((r) => (asked = r));
    const slow: Approver = {
      request: async () => {
        asked();
        await held;
        return 'approve';
      },
    };
    const rt = await build({ approval: 'suggest' }, slow);
    writes('late.txt');
    const running = turn(rt);
    await reached;
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('turn_in_progress');
    release();
    await running;
    expect(existsSync(join(h.workspace, 'late.txt'))).toBe(true);
  });

  it('every line is terminal-safe', async () => {
    const rt = await build();
    writes('n.txt');
    await turn(rt);
    const r = await runUndo(rt, {});
    for (const l of r.lines) expect(l).not.toMatch(/[\u001b\u0007\u202e]/);
  });
});

// What the model sees after /undo is what a resume of the session file would show, also after a compaction.

/** What a fresh resume of this runtime's session file would load, with the limits the runtime uses. */
const fresh = (rt: Runtime): Promise<LoadedSession> =>
  loadSession({
    dataDir: rt.dirs.data,
    root: rt.workspace.root,
    id: rt.session!.id,
    redact: rt.redact,
    maxHistoryTokens: MAX_HISTORY_TOKENS,
    reservedTokens: rt.reservedTokens,
  });
const messageRecords = (rt: Runtime): number =>
  (sessionText(rt).match(/"type":"message"/g) ?? []).length;
/** A compaction record that summarises everything up to message `covers`, as the loop would have written it. */
const summarise = (rt: Runtime, o: { turn: number; covers: number; coversTurn: number }): void =>
  rt.session!.append({
    type: 'compaction',
    turn: o.turn,
    ts: new Date().toISOString(),
    method: 'summary',
    summary: {
      text: [
        'Goal: write the files.',
        'State: a.txt exists and the work goes on.',
        'Decisions: plain files, no build step.',
        'Open items: nothing.',
      ].join('\n'),
      generation: 1,
      coversThroughTurn: o.coversTurn,
      files: [{ path: 'a.txt', turn: 1 }],
      undoneTurns: [],
    },
    boundary: '0123456789abcdef',
    coversThroughSeq: o.covers,
    keepSeqs: [],
    messageCount: messageRecords(rt),
    usage: { promptTokens: 10, completionTokens: 5, estimated: false },
  } as SessionRecord);
const chatBodies = (): string[] =>
  h.relay.requests.filter((r) => r.path.includes('chat')).map((r) => JSON.stringify(r.body));

describe('runUndo and the history the model sees', () => {
  it('after a full /undo the in-memory history equals the history of a fresh resume', async () => {
    const rt = await build();
    writes('a.txt');
    await turn(rt, 'first request');
    writes('b.txt');
    await turn(rt, 'second request');
    const before = rt.state.history.length;
    expect((await runUndo(rt, {})).kind).toBe('undone');
    expect(rt.state.history.length).toBeLessThan(before);
    const resumed = await fresh(rt);
    expect(rt.state.history).toEqual(resumed.history);
    expect(rt.state.trace).toEqual(resumed.trace);
    expect(JSON.stringify(rt.state.history)).not.toContain('second request');
    expect(JSON.stringify(rt.state.history)).toContain('first request');
    expect(rt.state.turn).toBe(2); // the number is not reused
  });

  it('the same after a compaction, which a position in the history could not follow', async () => {
    const rt = await build();
    writes('a.txt');
    await turn(rt, 'first request');
    writes('b.txt');
    await turn(rt, 'second request');
    summarise(rt, { turn: 2, covers: 4, coversTurn: 1 }); // the first turn is only a summary now
    expect((await rt.reloadHistory()).ok).toBe(true); // what a resume at this point shows
    expect(isSummaryMessage(rt.state.history[0]!)).toBe(true);
    expect(rt.state.summary?.coversThroughTurn).toBe(1);
    expect((await runUndo(rt, {})).kind).toBe('undone'); // turn 2
    const resumed = await fresh(rt);
    expect(rt.state.history).toEqual(resumed.history);
    expect(JSON.stringify(rt.state.history)).not.toContain('second request');
    expect(isSummaryMessage(rt.state.history[0]!)).toBe(true); // the summary is still there
    // and now the turn the summary covers: its files are restored, the history keeps the summary and says so
    expect((await runUndo(rt, {})).kind).toBe('undone'); // turn 1
    expect(existsSync(join(h.workspace, 'a.txt'))).toBe(false);
    const after = await fresh(rt);
    expect(rt.state.history).toEqual(after.history);
    expect(parseSummaryMessage(rt.state.history[0]!)?.undoneTurns).toEqual([1]);
    expect(rt.state.summary?.undoneTurns).toEqual([1]);
    expect(rt.state.turn).toBe(2);
  });

  it("the next request after /undo does not contain the undone turn's messages", async () => {
    const rt = await build();
    writes('a.txt');
    await turn(rt, 'first request');
    writes('b.txt');
    await turn(rt, 'second request MARKER-UNDONE');
    expect((await runUndo(rt, {})).kind).toBe('undone');
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    await turn(rt, 'third request');
    const last = chatBodies().at(-1)!;
    expect(last).toContain('first request');
    expect(last).toContain('third request');
    expect(last).not.toContain('MARKER-UNDONE');
    expect(rt.state.turn).toBe(3);
    // and the file agrees: a resume shows the same
    const resumed = await fresh(rt);
    expect(rt.state.history).toEqual(resumed.history);
  });

  it('a partial undo changes nothing in the history', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'old');
    const rt = await build();
    writes('a.txt', 'new');
    await turn(rt, 'first request');
    writeFileSync(join(h.workspace, 'a.txt'), 'the user changed this');
    const history = rt.state.history;
    const snapshot = JSON.stringify(history);
    const trace = JSON.stringify(rt.state.trace);
    expect((await runUndo(rt, {})).kind).toBe('partial');
    expect(rt.state.history).toBe(history); // the very same array
    expect(JSON.stringify(rt.state.history)).toBe(snapshot);
    expect(JSON.stringify(rt.state.trace)).toBe(trace);
    // a resume agrees: nothing was recorded
    expect((await fresh(rt)).history).toEqual(rt.state.history);
  });

  it('a history that cannot be reloaded is kept as it was, and the person is told', async () => {
    const rt = await build();
    writes('a.txt');
    await turn(rt, 'first request');
    const history = rt.state.history;
    const turnNo = rt.state.turn;
    rt.reloadHistory = () => Promise.resolve({ ok: false }); // the file could not be read
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('undone');
    expect(r.lines.join('\n')).toMatch(/could not be reloaded/);
    expect(rt.state.history).toBe(history);
    expect(rt.state.turn).toBe(turnNo);
  });
});

describe('Runtime.reloadHistory', () => {
  it('does nothing while a turn is running (no swap under a pending approval)', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const reached = new Promise<void>((r) => (asked = r));
    const slow: Approver = {
      request: async () => {
        asked();
        await held;
        return 'approve';
      },
    };
    const rt = await build({ approval: 'suggest' }, slow);
    writes('late.txt');
    const running = turn(rt, 'a request that is running');
    await reached;
    const history = rt.state.history;
    const before = JSON.stringify(history);
    expect((await rt.reloadHistory()).ok).toBe(false);
    expect(rt.state.history).toBe(history);
    expect(JSON.stringify(rt.state.history)).toBe(before);
    release();
    await running;
    expect(existsSync(join(h.workspace, 'late.txt'))).toBe(true);
    // and when nothing runs it works, and keeps the counters
    const turnNo = rt.state.turn;
    const tokens = rt.state.totalTokens;
    expect((await rt.reloadHistory()).ok).toBe(true);
    expect(rt.state.turn).toBe(turnNo);
    expect(rt.state.totalTokens).toBe(tokens);
    expect(rt.state.history).toEqual((await fresh(rt)).history);
  });

  it('a turn that starts while the file is being read wins: nothing is swapped', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const reached = new Promise<void>((r) => (asked = r));
    const slow: Approver = {
      request: async () => {
        asked();
        await held;
        return 'approve';
      },
    };
    const rt = await build({ approval: 'suggest' }, slow);
    writes('late.txt');
    const reloading = rt.reloadHistory(); // the first look at the state is now, before any await: no turn yet
    const running = turn(rt, 'a request that starts meanwhile'); // the turn is held at its approval
    await reached;
    expect((await reloading).ok).toBe(false); // the second look, after the file was read, sees the turn
    expect(JSON.stringify(rt.state.history)).toContain('a request that starts meanwhile');
    release();
    await running;
    expect(JSON.stringify(rt.state.history)).toContain('late.txt');
  });

  it('forgets a summary the file no longer has', async () => {
    const rt = await build();
    writes('a.txt');
    await turn(rt, 'first request');
    rt.state.summary = {
      text: 'Goal: stale',
      generation: 1,
      coversThroughTurn: 1,
      files: [],
      undoneTurns: [],
    };
    expect((await rt.reloadHistory()).ok).toBe(true);
    expect(rt.state.summary).toBeUndefined();
  });

  it('is not ok without a session file', async () => {
    const rt = await build({ noSession: true });
    expect((await rt.reloadHistory()).ok).toBe(false);
  });
});

// What the model sees after /undo is the whole conversation minus the undone turn, however long it is.

const bigText = (tag: string, tokens: number): string => {
  const unit = 'alpha beta gamma delta ';
  const per = estimateTokens(unit.repeat(1000)) / 1000;
  return `${tag} ${unit.repeat(Math.ceil(tokens / per))}`;
};
/** The session file of this runtime. */
const sessionFile = (rt: Runtime): string => {
  const dir = join(rt.dirs.data, 'sessions');
  for (const p of readdirSync(dir)) {
    const f = join(dir, p, `${rt.session!.id}.jsonl`);
    if (existsSync(f)) return f;
  }
  throw new Error('no session file');
};

describe('a long conversation and /undo', () => {
  it('keeps every older turn of a live conversation that is longer than a resume would load', async () => {
    // this is about /undo, not about compaction (which would summarise the old turns once the history is this long)
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), '[context]\nauto_compact = false\n', {
      mode: 0o600,
    });
    const rt = await build();
    const turns = ['req0', 'req1', 'req2', 'req3'];
    for (const [i, tag] of turns.entries()) {
      writes(`f${i}.txt`);
      await turn(rt, bigText(tag, 40_000));
    }
    expect(estimateTokens(JSON.stringify(rt.state.history))).toBeGreaterThan(MAX_HISTORY_TOKENS);
    expect((await runUndo(rt, {})).kind).toBe('undone'); // req3
    const kept = JSON.stringify(rt.state.history);
    for (const tag of ['req0', 'req1', 'req2']) expect(kept, tag).toContain(tag);
    expect(kept).not.toContain('req3');
    // nothing was left out, nothing was said about it, and the numbers match the file
    expect(rt.state.trace?.seqs.filter((n) => n > 0)[0]).toBe(1);
    const all = await loadSession({
      dataDir: rt.dirs.data,
      root: rt.workspace.root,
      id: rt.session!.id,
      redact: rt.redact,
    });
    expect(rt.state.history).toEqual(all.history);
  });

  it('after a resume that cut the oldest turns, /undo does not bring them back', async () => {
    const first = await build();
    for (const [i, tag] of ['old0', 'old1', 'old2'].entries()) {
      writes(`g${i}.txt`);
      await turn(first, bigText(tag, 40_000));
    }
    const id = first.session!.id;
    first.dispose();
    live.splice(live.indexOf(first), 1);
    const rt = await build({ resume: id });
    const resumed = JSON.stringify(rt.state.history);
    expect(resumed).not.toContain('old0'); // the resume cut it to fit
    expect(resumed).toContain('old2');
    writes('h.txt');
    await turn(rt, 'one more request');
    expect((await runUndo(rt, {})).kind).toBe('undone');
    const after = JSON.stringify(rt.state.history);
    expect(after).not.toContain('old0');
    expect(after).toContain('old2');
    expect(after).not.toContain('one more request');
  });

  it('says what is wrong with the file when it is reloaded, but not what the resume already said', async () => {
    const first = await build();
    writes('a.txt');
    await turn(first, 'first request');
    appendFileSync(sessionFile(first), 'this is not json\n');
    const id = first.session!.id;
    first.dispose();
    live.splice(live.indexOf(first), 1);
    const rt = await build({ resume: id });
    expect(rt.warnings.join('\n')).toMatch(/unreadable/);
    writes('b.txt');
    await turn(rt, 'second request');
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('undone');
    expect(r.lines.join('\n')).not.toMatch(/unreadable/); // the person has seen that one
    // a new problem is shown
    writes('c.txt');
    await turn(rt, 'third request');
    appendFileSync(sessionFile(rt), 'also not json\nand again not json\n');
    const again = await runUndo(rt, {});
    expect(again.lines.join('\n')).toMatch(/3 lines of the session file were unreadable/);
  });
});

describe('/undo of a turn whose commands cannot be undone', () => {
  const shellOnly = (): void =>
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'run_command', args: { command: 'echo hi' } }] },
      { kind: 'text', text: 'done' },
    ]);

  it('keeps the turn in the model memory, records nothing, and says so', async () => {
    const rt = await build();
    writes('a.txt');
    await turn(rt, 'first request');
    shellOnly();
    await turn(rt, 'second request RAN-A-COMMAND');
    const history = rt.state.history;
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('partial');
    expect(rt.state.history).toBe(history); // the same array: the model still knows what it ran
    expect(JSON.stringify(rt.state.history)).toContain('RAN-A-COMMAND');
    expect(sessionText(rt)).not.toMatch(/"type":"undo"/); // so a resume shows the same
    expect(r.lines.join('\n')).toMatch(/still contains turn 2/);
    expect((await fresh(rt)).history).toEqual(rt.state.history);
    // the turn is used up: the next /undo is about the turn before it
    expect((await runUndo(rt, {})).kind).toBe('undone');
    expect(JSON.stringify(rt.state.history)).not.toContain('first request');
  });
});

describe('a resumed session', () => {
  it('knows where its messages came from and which summary it starts with', async () => {
    const first = await build();
    writes('a.txt');
    await turn(first, 'first request');
    writes('b.txt');
    await turn(first, 'second request');
    summarise(first, { turn: 2, covers: 4, coversTurn: 1 });
    const id = first.session!.id;
    first.dispose();
    live.splice(live.indexOf(first), 1);
    const rt = await build({ resume: id });
    const loaded = await fresh(rt);
    expect(rt.state.trace).toEqual(loaded.trace);
    expect(rt.state.trace?.seqs[0]).toBe(0);
    expect(rt.state.trace?.seqs).toHaveLength(rt.state.history.length);
    expect(rt.state.summary).toEqual(loaded.summary);
    expect(rt.state.summary?.coversThroughTurn).toBe(1);
  });

  it('a reload forgets what the context meter observed about the old history', async () => {
    const rt = await build();
    writes('a.txt');
    await turn(rt, 'first request');
    rt.state.compaction = { auto: 3 };
    expect((await rt.reloadHistory()).ok).toBe(true);
    expect(rt.state.compaction).toBeUndefined();
  });
});
