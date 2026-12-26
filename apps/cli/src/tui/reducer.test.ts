// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { ActionSummary, AgentEvent } from '@frapto/agent-core';
import {
  LIVE_MAX_CHARS,
  cutPoint,
  liveRows,
  rowsOf,
  initialState,
  reduce,
  type Item,
  type UiAction,
  type UiState,
} from './reducer.ts';

const start = (): UiState => initialState({ mode: 'suggest', route: 'frapto/auto' });
const run = (s: UiState, ...events: (AgentEvent | UiAction)[]): UiState =>
  events.reduce((acc, e) => reduce(acc, e), s);
const action = (over: Partial<ActionSummary> = {}): ActionSummary => ({
  summary: 'Run a command',
  paths: [],
  command: 'npm test',
  ...over,
});
const tool = (s: UiState, id: string): Extract<Item, { kind: 'tool' }> => {
  const t = s.items.find((i) => i.kind === 'tool' && i.id === id);
  if (t === undefined || t.kind !== 'tool') throw new Error(`no tool item ${id}`);
  return t;
};
const done = (over: Partial<Extract<AgentEvent, { type: 'turn_completed' }>> = {}): AgentEvent => ({
  type: 'turn_completed',
  turn: 1,
  stopReason: 'complete',
  usage: { promptTokens: 10, completionTokens: 5 },
  toolCalls: 0,
  deniedCount: 0,
  ...over,
});

describe('reduce', () => {
  it('delta events build one assistant item and finish it on assistant_message', () => {
    let s = run(start(), { type: 'turn_started', turn: 1 });
    s = run(s, { type: 'message_delta', text: 'Hel' }, { type: 'message_delta', text: 'lo' });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ kind: 'assistant', text: 'Hello', done: false });
    expect(s.printed).toBe(0); // a streaming answer is live
    s = run(s, { type: 'assistant_message', text: 'Hello' });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ kind: 'assistant', text: 'Hello', done: true });
    expect(s.printed).toBe(1);
  });

  it('an assistant_message without deltas becomes a finished item, and an empty one nothing', () => {
    const s = run(start(), { type: 'assistant_message', text: 'Hi' });
    expect(s.items).toHaveLength(1);
    expect(run(start(), { type: 'assistant_message', text: '' }).items).toHaveLength(0);
  });

  it('a partial assistant_message closes the block and marks it', () => {
    const s = run(
      start(),
      { type: 'message_delta', text: 'half an ans' },
      { type: 'assistant_message', text: 'half an ans', partial: true },
    );
    expect(s.items[0]).toMatchObject({ done: true, partial: true });
  });

  it('tool lifecycle: proposed -> waiting -> running -> ok', () => {
    let s = run(start(), {
      type: 'tool_proposed',
      id: 'c1',
      tool: 'run_command',
      summary: action(),
    });
    expect(tool(s, 'c1')).toMatchObject({ status: 'running', summary: 'npm test' });
    expect(s.printed).toBe(0);
    s = run(s, {
      type: 'approval_requested',
      id: 'c1',
      tool: 'run_command',
      summary: action(),
      reason: 'mode: suggest',
      canRemember: true,
      hazards: 0,
      nonAscii: 0,
    });
    expect(tool(s, 'c1').status).toBe('waiting');
    expect(s.pendingApproval).toMatchObject({
      id: 'c1',
      canRemember: true,
      reason: 'mode: suggest',
    });
    s = run(s, { type: 'approval_resolved', id: 'c1', decision: 'approve' });
    expect(tool(s, 'c1').status).toBe('running');
    expect(s.pendingApproval).toBeUndefined();
    s = run(s, {
      type: 'tool_completed',
      id: 'c1',
      tool: 'run_command',
      isError: false,
      preview: 'ok',
    });
    expect(tool(s, 'c1')).toMatchObject({ status: 'ok', preview: 'ok' });
    expect(s.printed).toBe(1);
  });

  it('a failed tool, a user rejection and a policy denial are three different outcomes', () => {
    let s = start();
    for (const id of ['a', 'b', 'c']) {
      s = run(s, { type: 'tool_proposed', id, tool: 'edit_file', summary: action() });
    }
    s = run(
      s,
      { type: 'tool_completed', id: 'a', tool: 'edit_file', isError: true, preview: 'no match' },
      { type: 'approval_resolved', id: 'b', decision: 'reject' },
      { type: 'tool_completed', id: 'b', tool: 'edit_file', isError: true, preview: 'rejected' },
      { type: 'approval_resolved', id: 'c', decision: 'denied' },
      { type: 'tool_completed', id: 'c', tool: 'edit_file', isError: true, preview: 'denied' },
    );
    expect(tool(s, 'a')).toMatchObject({ status: 'failed' });
    expect(tool(s, 'b')).toMatchObject({ status: 'rejected', by: 'user' });
    expect(tool(s, 'c')).toMatchObject({ status: 'rejected', by: 'policy' });
  });

  it('a command shows its first line only in the ledger, the whole action stays available', () => {
    const s = run(start(), {
      type: 'tool_proposed',
      id: 'c1',
      tool: 'run_command',
      summary: action({ command: 'echo one\necho two' }),
    });
    expect(tool(s, 'c1').summary).toBe('echo one …');
    expect(tool(s, 'c1').action.command).toBe('echo one\necho two');
  });

  it('usage and relay meta accumulate', () => {
    let s = run(
      start(),
      { type: 'relay_meta', meta: { route: 'frapto/auto', target: 'openai/gpt' } },
      done({ usage: { promptTokens: 100, completionTokens: 20 } }),
    );
    s = run(s, done({ usage: { promptTokens: 50, completionTokens: 10, estimated: true } }));
    expect(s.usage).toEqual({ promptTokens: 150, completionTokens: 30, estimated: true });
    expect(s.relay).toMatchObject({ target: 'openai/gpt' });
  });

  it('turn_completed clears busy, the approval and any call left running', () => {
    let s = run(
      start(),
      { type: 'user_submitted', text: 'go' },
      { type: 'turn_started', turn: 1 },
      { type: 'tool_proposed', id: 'c1', tool: 'run_command', summary: action() },
      {
        type: 'approval_requested',
        id: 'c1',
        tool: 'run_command',
        summary: action(),
        reason: 'x',
        canRemember: false,
        hazards: 0,
        nonAscii: 0,
      },
    );
    expect(s.busy).toBe(true);
    s = run(s, done({ stopReason: 'aborted' }));
    expect(s.busy).toBe(false);
    expect(s.pendingApproval).toBeUndefined();
    expect(tool(s, 'c1').status).toBe('failed');
    expect(s.items[s.items.length - 1]).toMatchObject({
      kind: 'notice',
      msg: { key: 'tui.stopped' },
    });
  });

  it('an error event becomes a notice with its code, and the turn then completes', () => {
    const s = run(
      start(),
      { type: 'error', message: 'the relay refused', code: 'relay_http', outcomeUnknown: true },
      done({ stopReason: 'error' }),
    );
    const n = s.items.find((i) => i.kind === 'notice');
    expect(n).toMatchObject({
      tone: 'error',
      text: 'the relay refused',
      msg: { key: 'tui.error.relay_http' },
    });
    expect(s.busy).toBe(false);
  });

  it('retrying takes back the live text of the failed call, not what came before it', () => {
    let s = run(
      start(),
      { type: 'turn_started', turn: 1 },
      { type: 'message_delta', text: 'first call text' },
      { type: 'assistant_message', text: 'first call text' },
      { type: 'tool_proposed', id: 'c1', tool: 'read_file', summary: action() },
      { type: 'tool_completed', id: 'c1', tool: 'read_file', isError: false, preview: '' },
      { type: 'relay_meta', meta: {} },
      { type: 'message_delta', text: 'second call, cut' },
    );
    s = run(s, { type: 'retrying', reason: 'the stream dropped' });
    const texts = s.items
      .filter((i) => i.kind === 'assistant')
      .map((i) => (i as { text: string }).text);
    expect(texts).toEqual(['first call text']);
    expect(s.items[s.items.length - 1]).toMatchObject({
      kind: 'notice',
      msg: { key: 'tui.retrying' },
    });
    s = run(s, { type: 'message_delta', text: 'second call, whole' });
    expect(s.items.filter((i) => i.kind === 'assistant')).toHaveLength(2);
  });

  it('a long streaming answer is cut into finished pieces and a small live tail', () => {
    const lines = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
    let s = start();
    for (let i = 0; i < lines.length; i += 50) {
      s = run(s, { type: 'message_delta', text: lines.slice(i, i + 50) });
    }
    const live = s.items[s.items.length - 1] as Extract<Item, { kind: 'assistant' }>;
    expect(live.done).toBe(false);
    expect(rowsOf(live.text, 80)).toBeLessThanOrEqual(liveRows(24));
    expect(s.printed).toBe(s.items.length - 1); // everything but the tail went to the scrollback
    const all = s.items.map((i) => (i as { text: string }).text).join('');
    expect(all).toBe(lines); // nothing lost, nothing doubled
  });

  it('the room for a live answer follows the screen: rows - 6, at least 4', () => {
    expect(liveRows(24)).toBe(18);
    expect(liveRows(12)).toBe(6);
    expect(liveRows(5)).toBe(4);
    const text = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
    for (const rows of [10, 24, 50]) {
      let s = initialState({ mode: 'suggest', route: 'r', viewport: { rows, columns: 80 } });
      for (let i = 0; i < text.length; i += 30) {
        s = run(s, { type: 'message_delta', text: text.slice(i, i + 30) });
        const live = s.items[s.items.length - 1] as Extract<Item, { kind: 'assistant' }>;
        expect(rowsOf(live.text, 80), `rows ${rows}`).toBeLessThanOrEqual(liveRows(rows));
      }
      const all = s.items.map((i) => (i as { text: string }).text).join('');
      expect(all).toBe(text);
    }
  });

  it('wrapped rows count, not newlines: a long paragraph in a narrow terminal is cut', () => {
    const para = 'word '.repeat(200);
    let s = initialState({ mode: 'suggest', route: 'r', viewport: { rows: 20, columns: 40 } });
    s = run(s, { type: 'message_delta', text: para });
    const live = s.items[s.items.length - 1] as Extract<Item, { kind: 'assistant' }>;
    expect(rowsOf(live.text, 40)).toBeLessThanOrEqual(liveRows(20));
    expect(s.items.map((i) => (i as { text: string }).text).join('')).toBe(para);
  });

  it('a resize cuts the live answer again, and growing back changes nothing', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    let s = initialState({ mode: 'suggest', route: 'r', viewport: { rows: 60, columns: 80 } });
    s = run(s, { type: 'message_delta', text });
    expect(s.items).toHaveLength(1);
    s = run(s, { type: 'viewport', rows: 12, columns: 80 });
    const live = s.items[s.items.length - 1] as Extract<Item, { kind: 'assistant' }>;
    expect(rowsOf(live.text, 80)).toBeLessThanOrEqual(liveRows(12));
    const n = s.items.length;
    s = run(s, { type: 'viewport', rows: 60, columns: 80 });
    expect(s.items).toHaveLength(n);
    expect(s.items.map((i) => (i as { text: string }).text).join('')).toBe(text);
  });

  it('cutPoint leaves short answers alone', () => {
    expect(cutPoint('a\nb\nc', { rows: 24, columns: 80 })).toBe(-1);
  });

  it('one very long line is cut too, and never inside a surrogate pair', () => {
    const word = '😀 ';
    let s = start();
    s = run(s, { type: 'message_delta', text: word.repeat(Math.ceil(LIVE_MAX_CHARS / 3) + 100) });
    const live = s.items[s.items.length - 1] as Extract<Item, { kind: 'assistant' }>;
    expect(live.text.length).toBeLessThan(LIVE_MAX_CHARS);
    for (const i of s.items) {
      const t = (i as { text: string }).text;
      expect(/^[\udc00-\udfff]/.test(t)).toBe(false);
      expect(/[\ud800-\udbff]$/.test(t)).toBe(false);
    }
  });

  it('streaming a huge answer in many small deltas stays linear', () => {
    let s = start();
    const t0 = performance.now();
    for (let i = 0; i < 20_000; i++) s = run(s, { type: 'message_delta', text: `word${i} ` });
    expect(performance.now() - t0).toBeLessThan(2000);
    const live = s.items[s.items.length - 1] as Extract<Item, { kind: 'assistant' }>;
    expect(live.text.length).toBeLessThanOrEqual(LIVE_MAX_CHARS);
  });

  it('turn_completed with a stop reason adds a notice that says why', () => {
    const s = run(start(), done({ stopReason: 'max_tool_calls', detail: 'limit 50' }));
    expect(s.items[s.items.length - 1]).toMatchObject({
      kind: 'notice',
      tone: 'warn',
      msg: { key: 'tui.stop.max_tool_calls' },
    });
  });

  it('a detailCode shows its localised notice', () => {
    const cases = [
      ['complete', 'output_limit', 'tui.detail.output_limit'],
      ['complete', 'content_filter', 'tui.detail.content_filter'],
      ['max_tool_calls', 'tool_call_limit', 'tui.detail.tool_call_limit'],
      ['budget', 'token_budget', 'tui.detail.token_budget'],
      ['budget', 'wall_clock', 'tui.detail.wall_clock'],
      ['complete', 'context_full', 'tui.detail.context_full'],
    ] as const;
    for (const [stopReason, detailCode, key] of cases) {
      // the English sentence is deliberately unrelated: the notice comes from the code
      const s = run(start(), done({ stopReason, detailCode, detail: 'unrelated words' }));
      expect(s.items[s.items.length - 1], detailCode).toMatchObject({
        kind: 'notice',
        tone: 'warn',
        msg: { key },
      });
    }
  });

  it('a detailCode on an error stop adds no second notice: the error event already said it', () => {
    // (the loop only pairs these two with an error, but the rule is about the stop, not about the code)
    for (const detailCode of ['log_broken', 'checkpoint_failed', 'output_limit'] as const) {
      const s = run(start(), done({ stopReason: 'error', detailCode, detail: 'x' }));
      expect(s.items.filter((i) => i.kind === 'notice')).toEqual([]);
    }
  });

  it('a detailCode that is not one of ours (a deserialised event) falls back to the stop reason, never to a property of Object', () => {
    for (const detailCode of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'nope']) {
      const bad = { detailCode, detail: 'plain words' } as never;
      let s = run(start(), done({ stopReason: 'budget', ...(bad as object) }));
      expect(s.items[s.items.length - 1], detailCode).toMatchObject({
        kind: 'notice',
        msg: { key: 'tui.stop.budget' },
      });
      s = run(start(), done({ stopReason: 'complete', ...(bad as object) }));
      const last = s.items[s.items.length - 1] as { msg?: unknown; text: string };
      expect(last.msg, detailCode).toBeUndefined();
      expect(last.text).toBe('plain words');
    }
  });

  it('context_full is shown on a complete or budget stop and, like every code, not on an error stop', () => {
    // The rule: an `error` stop has already been explained by its `error` event, so no second notice is made for it
    // whatever the code. A turn that ends because the context is full without an `error` event must therefore not
    // use the stop reason `error` (Task 5 / 7 decide; the -p exit code for it is Task 7's).
    for (const stopReason of ['complete', 'budget'] as const) {
      const s = run(start(), done({ stopReason, detailCode: 'context_full', detail: 'x' }));
      expect(s.items[s.items.length - 1]).toMatchObject({
        msg: { key: 'tui.detail.context_full' },
      });
    }
    const e = run(start(), done({ stopReason: 'error', detailCode: 'context_full', detail: 'x' }));
    expect(e.items.filter((i) => i.kind === 'notice')).toEqual([]);
  });

  it('a complete turn with a detail but no detailCode still shows the detail as a plain notice', () => {
    const s = run(start(), done({ detail: 'Something odd happened.' }));
    const last = s.items[s.items.length - 1]!;
    expect(last).toMatchObject({ kind: 'notice', tone: 'warn', text: 'Something odd happened.' });
    expect('msg' in last).toBe(false);
  });

  it('messages typed during a turn are queued in order and leave the queue one at a time', () => {
    let s = run(start(), { type: 'queued', text: 'one' }, { type: 'queued', text: 'two' });
    expect(s.queue).toEqual(['one', 'two']);
    s = run(s, { type: 'dequeued' });
    expect(s.queue).toEqual(['two']);
  });

  it('reset (/new) starts the list again and bumps the epoch, keeping mode and route', () => {
    const s = run(
      run(start(), { type: 'mode', mode: 'auto-edit' }, { type: 'user_submitted', text: 'x' }),
      { type: 'reset' },
    );
    expect(s.items).toEqual([]);
    expect(s.epoch).toBe(1);
    expect(s.mode).toBe('auto-edit');
    expect(s.printed).toBe(0);
  });

  it('item keys are unique', () => {
    let s = start();
    for (let i = 0; i < 40; i++) {
      s = run(
        s,
        { type: 'notice', text: `n${i}` },
        { type: 'message_delta', text: 'a\n'.repeat(30) },
      );
    }
    const keys = s.items.map((i) => i.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('compaction events', () => {
  const started: AgentEvent = { type: 'compaction_started', reason: 'auto', beforeTokens: 84_100 };
  const completed = (
    over: Partial<Extract<AgentEvent, { type: 'compaction_completed' }>> = {},
  ): AgentEvent => ({
    type: 'compaction_completed',
    reason: 'auto',
    method: 'summary',
    beforeTokens: 84_100,
    afterTokens: 21_400,
    replacedMessages: 30,
    generation: 1,
    usage: { promptTokens: 80_000, completionTokens: 900 },
    ...over,
  });
  const notices = (s: UiState): Extract<Item, { kind: 'notice' }>[] =>
    s.items.filter((i): i is Extract<Item, { kind: 'notice' }> => i.kind === 'notice');

  it('started and completed are one notice line each, with the sizes as short numbers', () => {
    const s = run(start(), started, completed());
    const n = notices(s);
    expect(n).toHaveLength(2);
    expect(n[0]).toMatchObject({
      tone: 'info',
      mark: 'compact',
      msg: { key: 'tui.compact.started' },
    });
    expect(n[1]).toMatchObject({
      tone: 'ok',
      msg: { key: 'tui.compact.done', params: { before: '84k', after: '21k' } },
    });
  });

  it('small sizes keep one decimal below 10k and are exact below 1000', () => {
    const s = run(start(), completed({ beforeTokens: 9_540, afterTokens: 640 }));
    expect(notices(s)[0]).toMatchObject({ msg: { params: { before: '9.5k', after: '640' } } });
  });

  it('cutting old tool results says so and is not called a summary', () => {
    const s = run(start(), completed({ method: 'elision' }));
    expect(notices(s)[0]).toMatchObject({ tone: 'ok', msg: { key: 'tui.compact.elided' } });
  });

  it("a failure shows its code and what the turn does next; the loop's own sentence is not shown", () => {
    const f = (fallback: 'continued' | 'elided' | 'stopped'): UiState =>
      run(start(), {
        type: 'compaction_failed',
        reason: 'auto',
        code: 'summarizer_failed',
        message: 'ENGLISH SENTENCE FROM THE LOOP',
        fallback,
      });
    expect(notices(f('continued'))[0]).toMatchObject({
      tone: 'warn',
      mark: 'failed',
      msg: { key: 'tui.compact.failed_continued', params: { code: 'summarizer_failed' } },
    });
    expect(notices(f('elided'))[0]).toMatchObject({ msg: { key: 'tui.compact.failed_elided' } });
    expect(notices(f('stopped'))[0]).toMatchObject({ msg: { key: 'tui.compact.failed_stopped' } });
    expect(JSON.stringify(notices(f('continued')))).not.toContain('ENGLISH SENTENCE');
  });

  it('nothing to compact and an abort have their own plain sentences', () => {
    const f = (code: 'nothing_to_compact' | 'aborted'): Item =>
      notices(
        run(start(), {
          type: 'compaction_failed',
          reason: 'manual',
          code,
          message: 'x',
          fallback: 'continued',
        }),
      )[0]!;
    expect(f('nothing_to_compact')).toMatchObject({
      tone: 'info',
      msg: { key: 'tui.compact.nothing' },
    });
    expect(f('aborted')).toMatchObject({ msg: { key: 'tui.compact.aborted' } });
  });

  it('a compaction does not start a turn, end one, or touch the busy flag and usage', () => {
    const before = start();
    const s = run(before, started, completed());
    expect(s.busy).toBe(before.busy);
    expect(s.usage).toEqual(before.usage);
  });

  it('a compaction in the middle of a turn keeps the turn going', () => {
    let s = run(start(), { type: 'turn_started', turn: 1 }, started, completed());
    expect(s.busy).toBe(true);
    s = run(s, done());
    expect(s.busy).toBe(false);
  });

  it('trimmed tool results are counted apart from summaries, and a new conversation starts the count again', () => {
    let s = run(start(), completed({ method: 'elision' }), completed({ method: 'elision' }));
    expect(s.elisions).toBe(2);
    s = run(s, completed({ method: 'summary' }));
    expect(s.elisions).toBe(2);
    expect(run(s, { type: 'reset' }).elisions).toBe(0);
    expect(start().elisions).toBe(0);
  });

  it('a compaction that ended without an event (a bug in it) clears the "compacting" hint', () => {
    const s = run(start(), started);
    expect(s.compacting).toBe(true);
    expect(run(s, { type: 'compaction_ended' }).compacting).not.toBe(true);
    // nothing to clear: the very same state
    const idle = start();
    expect(run(idle, { type: 'compaction_ended' })).toBe(idle);
  });

  it('between started and the end of an idle compaction the screen is "compacting"; inside a turn it is not', () => {
    let s = run(start(), started);
    expect(s.compacting).toBe(true);
    s = run(s, completed());
    expect(s.compacting).not.toBe(true);
    s = run(start(), started, {
      type: 'compaction_failed',
      reason: 'manual',
      code: 'aborted',
      message: 'x',
      fallback: 'continued',
    });
    expect(s.compacting).not.toBe(true);
    const inTurn = run(start(), { type: 'turn_started', turn: 1 }, started);
    expect(inTurn.compacting).not.toBe(true);
  });
});
