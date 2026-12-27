// SPDX-License-Identifier: Apache-2.0
//
// The bridge between the engine's approver and the screen. Whatever goes wrong, the answer is no.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runTurn, SUMMARIZER_SYSTEM_PROMPT } from '@frapto/agent-core';
import type { AgentEvent, ApprovalDecision } from '@frapto/agent-core';
import { compose, type Runtime } from '../compose.ts';
import { createTranslator } from '../messages/index.ts';
import { startHarness, type Harness } from '../testing.ts';
import { createApproverBridge, createHost } from './host-runtime.ts';
import type { ApprovalRequest, TuiHost } from './host.ts';
import { createTrustOffers } from './trust-offers.ts';

const req = { id: 'c1', tool: 'run_command' } as unknown as ApprovalRequest;

describe('the approver bridge fails closed', () => {
  it('with nobody attached the answer is reject, not approve', async () => {
    const b = createApproverBridge();
    expect(await b.approver.request(req, new AbortController().signal)).toBe('reject');
  });

  it('after the screen detaches, the answer is reject again', async () => {
    const b = createApproverBridge();
    b.attach(() => Promise.resolve('approve'));
    expect(await b.approver.request(req, new AbortController().signal)).toBe('approve');
    b.attach(undefined);
    expect(await b.approver.request(req, new AbortController().signal)).toBe('reject');
  });

  it('a signal that is already aborted is reject, and the screen is never asked', async () => {
    const b = createApproverBridge();
    let asked = 0;
    b.attach(() => {
      asked++;
      return Promise.resolve('approve');
    });
    const c = new AbortController();
    c.abort();
    expect(await b.approver.request(req, c.signal)).toBe('reject');
    expect(asked).toBe(0);
  });

  it('a handler that throws or rejects is reject', async () => {
    const b = createApproverBridge();
    b.attach(() => Promise.reject(new Error('boom')));
    expect(await b.approver.request(req, new AbortController().signal)).toBe('reject');
    b.attach(() => {
      throw new Error('sync boom');
    });
    await expect(
      Promise.resolve(b.approver.request(req, new AbortController().signal)),
    ).resolves.toBe('reject' satisfies ApprovalDecision);
  });
});

describe('the host over a real runtime: /compact and /status', () => {
  const GOOD = [
    'Goal: SUMMARY BODY MUST NOT BE SHOWN.',
    'State: the work is half done.',
    'Decisions: none so far.',
    'Open items: finish the work.',
  ].join('\n');
  let h: Harness;
  const live: Runtime[] = [];
  beforeEach(async () => {
    h = await startHarness();
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'cli.toml'),
      '[context]\nwindow_tokens = 60000\nsummary_max_tokens = 400\nkeep_recent_tokens = 1000\n',
      { mode: 0o600 },
    );
  });
  afterEach(async () => {
    for (const rt of live.splice(0)) rt.dispose();
    await h.cleanup();
  });

  async function open(): Promise<{ host: TuiHost; rt: Runtime }> {
    const bridge = createApproverBridge();
    const rt = await compose({
      args: h.args(),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: bridge.approver,
      home: h.userHome,
    });
    live.push(rt);
    const host = createHost({
      rt,
      version: '1',
      cwd: rt.workspace.root,
      t: createTranslator('en'),
      bridge,
      offers: createTrustOffers(),
      recompose: () => Promise.reject(new Error('not used')),
    });
    return { host, rt };
  }
  const talk = async (rt: Runtime, n: number): Promise<void> => {
    for (let i = 0; i < n; i++) {
      h.relay.script([{ kind: 'text', text: `answer ${i}` }]);
      await runTurn(
        rt.deps,
        rt.state,
        `question ${i} ` + 'y'.repeat(8000),
        new AbortController().signal,
        () => undefined,
      );
    }
  };

  it('compact summarises the live conversation, emits numbers only and does not start a turn', async () => {
    const { host, rt } = await open();
    await talk(rt, 4);
    const before = rt.state.turn;
    h.relay.script([{ kind: 'text', text: GOOD }]);
    const events: AgentEvent[] = [];
    const r = await host.compact(undefined, new AbortController().signal, (e) => events.push(e));
    expect(r).toEqual({ status: 'compacted' });
    expect(events.map((e) => e.type)).toEqual(['compaction_started', 'compaction_completed']);
    expect(rt.state.turn).toBe(before);
    expect(rt.state.summary?.generation).toBe(1);
    // nothing the summariser wrote is in what the screen is given
    expect(JSON.stringify(events)).not.toContain('SUMMARY BODY');
  });

  it("the focus goes in the summariser's user message and never in its system prompt", async () => {
    const { host, rt } = await open();
    await talk(rt, 4);
    h.relay.script([{ kind: 'text', text: GOOD }]);
    await host.compact(
      'keep the NAMES of failing tests',
      new AbortController().signal,
      () => undefined,
    );
    const req = h.relay.requests.at(-1)!.body as { messages: { role: string; content: string }[] };
    expect(req.messages[0]!.content).toBe(SUMMARIZER_SYSTEM_PROMPT);
    expect(req.messages[0]!.role).toBe('system');
    expect(req.messages[0]!.content).not.toContain('NAMES');
    const rest = req.messages.slice(1);
    expect(rest.every((m) => m.role === 'user')).toBe(true);
    expect(JSON.stringify(rest)).toContain('keep the NAMES of failing tests');
  });

  it('with nothing old enough it fails with nothing_to_compact and calls no model', async () => {
    const { host, rt } = await open();
    await talk(rt, 1);
    const calls = h.relay.requests.length;
    const events: AgentEvent[] = [];
    const r = await host.compact(undefined, new AbortController().signal, (e) => events.push(e));
    expect(r).toEqual({ status: 'failed', code: 'nothing_to_compact' });
    expect(h.relay.requests.length).toBe(calls);
    expect(events.at(-1)).toMatchObject({ type: 'compaction_failed', code: 'nothing_to_compact' });
  });

  it('refuses while a turn runs, and does nothing', async () => {
    const { host, rt } = await open();
    h.relay.script([{ kind: 'text', text: 'slow', stallAfterChunks: 1, chunks: 3 }]);
    const ac = new AbortController();
    const running = runTurn(rt.deps, rt.state, 'go', ac.signal, () => undefined);
    await expect
      .poll(() => h.relay.requests.filter((q) => q.path === '/v1/chat/completions').length)
      .toBe(1);
    const events: AgentEvent[] = [];
    const r = await host.compact(undefined, new AbortController().signal, (e) => events.push(e));
    expect(r).toEqual({ status: 'busy' });
    expect(events).toEqual([]);
    ac.abort();
    await running;
  });

  it('Ctrl-C (the signal) during the summary leaves the history exactly as it was', async () => {
    const { host, rt } = await open();
    await talk(rt, 4);
    const history = JSON.stringify(rt.state.history);
    h.relay.script([{ kind: 'hang' }]);
    const ac = new AbortController();
    const events: AgentEvent[] = [];
    const pending = host.compact(undefined, ac.signal, (e) => events.push(e));
    await expect
      .poll(() => h.relay.requests.filter((q) => q.path === '/v1/chat/completions').length)
      .toBe(5);
    ac.abort();
    expect(await pending).toEqual({ status: 'failed', code: 'aborted' });
    expect(JSON.stringify(rt.state.history)).toBe(history);
    expect(rt.state.summary).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: 'compaction_failed', code: 'aborted' });
    // and the next turn works on the old history
    h.relay.script([{ kind: 'text', text: 'fine' }]);
    await runTurn(rt.deps, rt.state, 'again', new AbortController().signal, () => undefined);
    expect(rt.state.history.at(-1)).toMatchObject({ role: 'assistant' });
  });

  it('a bug inside the compaction is a failed result, not a rejection that takes the screen down', async () => {
    const { host, rt } = await open();
    await talk(rt, 4);
    const history = JSON.stringify(rt.state.history);
    // whatever throws (here: the clock the loop stamps its records with)
    rt.deps.now = () => {
      throw new Error('bug in the clock');
    };
    h.relay.script([{ kind: 'text', text: GOOD }]);
    const r = await host.compact(undefined, new AbortController().signal, () => undefined);
    expect(r).toEqual({ status: 'failed', code: 'summarizer_failed' });
    expect(JSON.stringify(rt.state.history)).toBe(history);
    expect(rt.state.summary).toBeUndefined();
  });

  it('status().context: a rough size, the window, whether it was set, and the generation', async () => {
    const { host, rt } = await open();
    const c0 = host.status().context;
    expect(c0).toMatchObject({
      windowTokens: 60_000,
      windowSet: true,
      generation: 0,
      autoCompact: true,
    });
    expect(c0.estimatedTokens).toBeGreaterThan(rt.reservedTokens - 1);
    await talk(rt, 4);
    const c1 = host.status().context;
    expect(c1.estimatedTokens).toBeGreaterThan(c0.estimatedTokens);
    h.relay.script([{ kind: 'text', text: GOOD }]);
    await host.compact(undefined, new AbortController().signal, () => undefined);
    const c2 = host.status().context;
    expect(c2.generation).toBe(1);
    expect(c2.estimatedTokens).toBeLessThan(c1.estimatedTokens);
  });

  it('status().sandbox is the sandbox the session was composed with', async () => {
    const { host, rt } = await open();
    expect(host.status().sandbox).toEqual({ status: { state: 'off' }, mode: 'off' });
    expect(host.status().sandbox).toEqual(rt.sandbox);
  });

  it('status().context says the window is the default when cli.toml does not set it', async () => {
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), '', { mode: 0o600 });
    const { host } = await open();
    expect(host.status().context).toMatchObject({ windowTokens: 128_000, windowSet: false });
  });
});
