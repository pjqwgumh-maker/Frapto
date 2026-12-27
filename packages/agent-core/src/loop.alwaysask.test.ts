// SPDX-License-Identifier: Apache-2.0
//
// An `alwaysAsk` tool inside the real loop with the real permission engine: it asks every time, "always" does
// not stick (the loop never calls `remember`, and the engine would store nothing if it did), and a person who
// is not there (`-p`, `exec`) means a rejection the model is told about.

import type { ChatBackend, ChatEvent, ToolCall } from '@frapto/relay-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from './limits.js';
import { runTurn } from './loop.js';
import { APPROVAL_MODES, PermissionEngine, type ApprovalMode } from './permissions/engine.js';
import { emptyRules, parseRules } from './permissions/rules.js';
import { createRedactor } from './redact.js';
import { ToolRegistry } from './tools/registry.js';
import { makeBox, makeCtx, recordingCheckpoint, type Box } from './tools/testbox.js';
import type {
  AgentDeps,
  AgentEvent,
  AgentState,
  ApprovalDecision,
  Approver,
  PlannedCall,
  Tool,
} from './types.js';

const NAME = 'mcp__fs__read';
const call = (id: string): ToolCall => ({ id, name: NAME, argsJson: '{}' });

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
  mode: ApprovalMode;
  answer: ApprovalDecision;
  alwaysAsk: boolean;
  calls: number;
  deny?: boolean;
}) {
  const ctx = await makeCtx(box);
  let runs = 0;
  // an `mcp__` tool without the flag cannot be registered at all, so the control case is an ordinary name
  const name = o.alwaysAsk ? NAME : 'remote_read_plain';
  const tool: Tool = {
    name,
    description: 'x',
    parameters: { type: 'object' },
    kind: 'read',
    trust: 'external',
    alwaysAsk: o.alwaysAsk,
    parse: (a) => a,
    describe: () => Promise.resolve({ summary: 'remote read', paths: [] }),
    run: () => {
      runs++;
      return Promise.resolve({ content: 'RESULT' });
    },
  };
  const user =
    o.deny === true
      ? parseRules(`[[deny]]\ntool = "${name}"\nmatch = ["*"]\n`, 'user').rules
      : parseRules(`[[allow]]\ntool = "${name}"\nmatch = ["*"]\n`, 'user').rules;
  const engine = new PermissionEngine({
    mode: o.mode,
    user,
    project: emptyRules(),
    root: ctx.workspace.root,
  });
  const remembered: PlannedCall[] = [];
  const gate = {
    decide: engine.decide.bind(engine),
    remember: (p: PlannedCall): void => {
      remembered.push(p);
      engine.remember(p);
    },
  };
  const requests: { canRemember: boolean; reason: string }[] = [];
  const approver: Approver = {
    request: (req) => {
      requests.push({ canRemember: req.canRemember, reason: req.reason });
      return Promise.resolve(o.answer);
    },
  };
  const rounds: ToolCall[][] = [];
  for (let i = 0; i < o.calls; i++) rounds.push([{ ...call(`c${i + 1}`), name }]);
  const deps: AgentDeps = {
    backend: backendOf(rounds),
    model: 'frapto/auto',
    tools: new ToolRegistry([tool]),
    gate,
    approver,
    limits: DEFAULT_LIMITS,
    redact: createRedactor([]),
    systemPrompt: 'SYSTEM',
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
  const resolved = events.flatMap((e) => (e.type === 'approval_resolved' ? [e.decision] : []));
  return { runs: () => runs, requests, remembered, results, resolved, state };
}

describe('alwaysAsk in the loop', () => {
  it('an alwaysAsk tool called twice asks twice even after approve_always', async () => {
    for (const mode of APPROVAL_MODES) {
      const r = await play({ mode, answer: 'approve_always', alwaysAsk: true, calls: 2 });
      expect(r.requests, mode).toHaveLength(2);
      for (const q of r.requests) {
        expect(q.canRemember).toBe(false);
        expect(q.reason).toBe('external tool: always asks');
      }
      expect(r.runs(), mode).toBe(2);
      // nothing was remembered, so the record says a plain approval, never "always"
      expect(r.remembered, mode).toHaveLength(0);
      expect(r.resolved, mode).toEqual(['approve', 'approve']);
    }
  });

  it('the same tool without the flag is allowed by its allow rule and never asks (the flag is the difference)', async () => {
    const r = await play({ mode: 'full-auto', answer: 'approve', alwaysAsk: false, calls: 2 });
    expect(r.requests).toHaveLength(0);
    expect(r.runs()).toBe(2);
  });

  it('a non-interactive approver rejects it and the model is told it was rejected', async () => {
    const r = await play({ mode: 'full-auto', answer: 'reject', alwaysAsk: true, calls: 1 });
    expect(r.requests).toHaveLength(1);
    expect(r.runs()).toBe(0);
    expect(r.resolved).toEqual(['reject']);
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatch(/rejected/i);
    expect(r.results[0]).not.toContain('RESULT');
  });

  it('a deny rule denies without asking anybody', async () => {
    const r = await play({
      mode: 'full-auto',
      answer: 'approve',
      alwaysAsk: true,
      calls: 1,
      deny: true,
    });
    expect(r.requests).toHaveLength(0);
    expect(r.runs()).toBe(0);
    expect(r.resolved).toEqual(['denied']);
  });

  it('an approved call taints the session (the tool is external)', async () => {
    const r = await play({ mode: 'full-auto', answer: 'approve', alwaysAsk: true, calls: 1 });
    expect(r.runs()).toBe(1);
    expect(r.state.tainted).toBe(true);
  });
});
