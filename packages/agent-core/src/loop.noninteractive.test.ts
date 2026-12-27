// SPDX-License-Identifier: Apache-2.0
//
// An approver that cannot ASK because nobody is there (`-p`, `exec`): the call is not run and the model is told the
// true reason, in fixed words. It must not hear "the user rejected this" (nobody was asked), and it must not hear
// anything that reads as a fault of the tool or of an MCP server (it would blame the server, or try another way round).
import type { ChatBackend, ChatEvent, ToolCall } from '@frapto/relay-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from './limits.js';
import { NON_INTERACTIVE_REFUSAL, runTurn } from './loop.js';
import { PermissionEngine, type ApprovalMode } from './permissions/engine.js';
import { emptyRules } from './permissions/rules.js';
import { createRedactor } from './redact.js';
import { ToolRegistry } from './tools/registry.js';
import { makeBox, makeCtx, recordingCheckpoint, type Box } from './tools/testbox.js';
import { ApprovalNonInteractiveError, ApprovalUnavailableError } from './types.js';
import type { AgentDeps, AgentEvent, AgentState, Approver, SessionRecord, Tool } from './types.js';

function backendOf(rounds: ToolCall[][]): ChatBackend {
  let n = 0;
  return {
    stream() {
      const calls = rounds[n++] ?? [];
      return (async function* (): AsyncGenerator<ChatEvent> {
        if (calls.length > 0) {
          yield { type: 'done', finishReason: 'tool_calls', toolCalls: calls, partial: false };
        } else {
          yield { type: 'text', delta: 'done' };
          yield { type: 'done', finishReason: 'stop', toolCalls: [], partial: false };
        }
      })();
    },
  };
}

let box: Box;
beforeEach(() => {
  box = makeBox();
});
afterEach(() => box.cleanup());

async function play(o: {
  name: string;
  mode: ApprovalMode;
  alwaysAsk: boolean;
  approver: Approver;
}) {
  const ctx = await makeCtx(box);
  const saved: SessionRecord[] = [];
  let runs = 0;
  const tool: Tool = {
    name: o.name,
    description: 'x',
    parameters: { type: 'object' },
    kind: o.alwaysAsk ? 'network' : 'write',
    trust: o.alwaysAsk ? 'external' : 'local',
    alwaysAsk: o.alwaysAsk,
    parse: (a) => a,
    describe: () => Promise.resolve({ summary: 'thing', paths: [] }),
    run: () => {
      runs++;
      return Promise.resolve({ content: 'RESULT' });
    },
  };
  const engine = new PermissionEngine({
    mode: o.mode,
    user: emptyRules(),
    project: emptyRules(),
    root: ctx.workspace.root,
  });
  const deps: AgentDeps = {
    backend: backendOf([[{ id: 'c1', name: o.name, argsJson: '{}' }]]),
    model: 'frapto/auto',
    tools: new ToolRegistry([tool]),
    gate: { decide: engine.decide.bind(engine), remember: () => undefined },
    approver: o.approver,
    limits: DEFAULT_LIMITS,
    redact: createRedactor([]),
    systemPrompt: 'SYSTEM',
    sink: { append: (r) => void saved.push(r) },
    context: {
      workspace: ctx.workspace,
      cwd: box.proj,
      checkpoint: recordingCheckpoint([]),
      limits: DEFAULT_LIMITS,
      env: { passthrough: [] },
    },
  };
  const state: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
  const events: AgentEvent[] = [];
  await runTurn(deps, state, 'go', new AbortController().signal, (e) => void events.push(e));
  const results = state.history.flatMap((m) => (m.role === 'tool' ? [m.content] : []));
  const done = events.find((e) => e.type === 'turn_completed');
  return {
    runs: () => runs,
    audit: () => saved.flatMap((r) => (r.type === 'approval' ? [r.decision as string] : [])),
    results,
    state,
    denied: done?.type === 'turn_completed' ? done.deniedCount : -1,
    resolved: events.flatMap((e) => (e.type === 'approval_resolved' ? [e.decision] : [])),
  };
}

const nobody: Approver = {
  request: () => Promise.reject(new ApprovalNonInteractiveError()),
};

describe('an approver that cannot ask because nobody is there', () => {
  it('an mcp tool is not run, the model is told why in fixed words, and the server is not blamed', async () => {
    const r = await play({
      name: 'mcp__fs__read',
      mode: 'full-auto',
      alwaysAsk: true,
      approver: nobody,
    });
    expect(r.runs()).toBe(0);
    expect(r.state.tainted).toBe(false); // nothing was read: nothing to be wary of
    expect(r.results).toHaveLength(1);
    // the loop's own wrapper (a header line and an end line) is not part of the sentence
    const text = (r.results[0] ?? '').split('\n').slice(1, -1).join('\n');
    expect(text.length).toBeGreaterThan(50);
    expect(text).toMatch(/was not run/i);
    expect(text).toMatch(/needs (the user's )?approval/i);
    expect(text).toMatch(/non-interactive/i);
    expect(text).toMatch(/nobody (was|could be) asked|no one (was|could be) asked/i);
    // not "the user said no", and not a fault of the tool or the server
    expect(text).not.toMatch(/rejected/i);
    expect(text).not.toMatch(/\b(failed|crashed|broken|unavailable|error|timed out)\b/i);
    expect(text).toMatch(/nothing is wrong with the tool/i);
    expect(text).toMatch(/do not retry/i);
    expect(text).not.toContain('RESULT');
    expect(r.resolved).toEqual(['reject']);
    expect(r.denied).toBe(1);
    // the session file says "nobody was asked", which is not what a person's rejection looks like
    expect(r.audit()).toEqual(['unavailable']);
    // the words are pinned whole (nothing is appended to them: no call id, no echo of the arguments)
    expect(text).toBe(NON_INTERACTIVE_REFUSAL);
    expect(NON_INTERACTIVE_REFUSAL).toBe(
      "The action was not run: it needs the user's approval, and this session is non-interactive, so nobody was asked. " +
        'Nothing is wrong with the tool or with the server it comes from. ' +
        'Do not retry it unchanged and do not look for another way to do the same thing; tell the user what you wanted to do, ' +
        'so that they can run it in an interactive session or change the approval settings.',
    );
  });

  it('an ordinary tool that needs approval hears the same true reason', async () => {
    const r = await play({ name: 'write_it', mode: 'suggest', alwaysAsk: false, approver: nobody });
    expect(r.runs()).toBe(0);
    expect(r.results[0]).toMatch(/non-interactive/i);
    expect(r.results[0]).not.toMatch(/rejected/i);
  });

  it('a person who says no still hears that the user rejected it', async () => {
    const no: Approver = { request: () => Promise.resolve('reject') };
    const r = await play({ name: 'mcp__fs__read', mode: 'suggest', alwaysAsk: true, approver: no });
    expect(r.results[0]).toMatch(/The user rejected this action/);
    expect(r.results[0]).not.toMatch(/non-interactive/i);
  });

  it('an internal limit keeps its own words', async () => {
    const lim: Approver = { request: () => Promise.reject(new ApprovalUnavailableError()) };
    const r = await play({
      name: 'mcp__fs__read',
      mode: 'suggest',
      alwaysAsk: true,
      approver: lim,
    });
    expect(r.results[0]).toMatch(/internal limit/i);
    expect(r.results[0]).not.toMatch(/non-interactive/i);
  });

  it('the error is an ApprovalUnavailableError (code that only knows the old class still treats it as nobody-asked)', () => {
    expect(new ApprovalNonInteractiveError()).toBeInstanceOf(ApprovalUnavailableError);
    expect(new ApprovalNonInteractiveError().name).toBe('ApprovalNonInteractiveError');
  });
});
