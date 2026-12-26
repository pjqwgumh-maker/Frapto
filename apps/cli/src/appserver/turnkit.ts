// SPDX-License-Identifier: Apache-2.0
//
// For the tests of turns, approvals, undo and compaction in the app-server: the REAL agent loop with a scripted model,
// scripted tools and a gate that asks for everything that is not a read, in a fake runtime (testkit.ts). Nothing here is
// imported by the shipped program.
import { ToolRegistry, DEFAULT_LIMITS } from '@frapto/agent-core';
import type {
  ActionSummary,
  AgentDeps,
  AgentState,
  Decision,
  PermissionGate,
  PlannedCall,
  SessionRecord,
  Tool,
  ToolContext,
  ToolOutput,
  WorkspaceLike,
  Limits,
} from '@frapto/agent-core';
import type { ChatBackend, ChatEvent, ChatRequest, ToolCall } from '@frapto/relay-client';
import { createRedactor } from '@frapto/agent-core';
import type { ComposeRequest } from './server.ts';
import type { FakeRuntimeOptions, Rig } from './testkit.ts';

export type Step =
  | ChatEvent[]
  | { events: ChatEvent[]; hang: 'until-abort' | 'forever' }
  | ((req: ChatRequest, signal: AbortSignal) => AsyncIterable<ChatEvent>);

export interface ScriptedBackend extends ChatBackend {
  requests: ChatRequest[];
  calls(): number;
}

/** A model that plays one step per call (the last one repeats). */
export function scripted(steps: Step[]): ScriptedBackend {
  const requests: ChatRequest[] = [];
  let n = 0;
  return {
    requests,
    calls: () => n,
    stream(req, signal) {
      requests.push(structuredClone(req));
      const step = steps[Math.min(n, steps.length - 1)]!;
      n++;
      if (typeof step === 'function') return step(req, signal);
      return (async function* () {
        const events = Array.isArray(step) ? step : step.events;
        for (const e of events) yield e;
        if (!Array.isArray(step)) {
          if (step.hang === 'forever') await new Promise<never>(() => {});
          await new Promise<void>((_, reject) => {
            const fail = (): void => reject(new DOMException('aborted', 'AbortError'));
            if (signal.aborted) fail();
            else signal.addEventListener('abort', fail, { once: true });
          });
        }
      })();
    },
  };
}

export const text = (delta: string): ChatEvent => ({ type: 'text', delta });
export const doneEv = (o: Partial<Extract<ChatEvent, { type: 'done' }>> = {}): ChatEvent => ({
  type: 'done',
  finishReason: 'stop',
  toolCalls: [],
  partial: false,
  ...o,
});
export const answer = (t: string): ChatEvent[] => [
  { type: 'meta', meta: { requestId: 'r1' } },
  text(t),
  doneEv({ usage: { promptTokens: 10, completionTokens: 5 } }),
];
export const call = (name: string, args: unknown, id = `c_${name}`): ToolCall => ({
  id,
  name,
  argsJson: JSON.stringify(args),
});
export const toolCalls = (calls: ToolCall[]): ChatEvent[] => [
  doneEv({ finishReason: 'tool_calls', toolCalls: calls }),
];

export interface ToolOpts {
  kind?: Tool['kind'];
  run?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutput>;
  describe?: (args: Record<string, unknown>) => Promise<ActionSummary>;
}

export function makeTool(
  name: string,
  o: ToolOpts = {},
): Tool<Record<string, unknown>> & { runs: number } {
  const t = {
    runs: 0,
    name,
    description: `the ${name} tool`,
    parameters: { type: 'object', properties: {} },
    kind: o.kind ?? 'exec',
    trust: 'local' as const,
    parse: (a: unknown) => a as Record<string, unknown>,
    describe: o.describe ?? (async () => ({ summary: `${name}()`, paths: [] })),
    async run(args: Record<string, unknown>, ctx: ToolContext) {
      t.runs++;
      return o.run ? o.run(args, ctx) : { content: `${name} ok` };
    },
  };
  return t;
}

/** Reads are allowed; everything else asks (and may be remembered); `deny` names are refused. */
export function askGate(o: { deny?: string[] } = {}): PermissionGate & {
  remembered: PlannedCall[];
} {
  const g = {
    remembered: [] as PlannedCall[],
    decide: (p: PlannedCall): Decision => {
      if (o.deny?.includes(p.tool.name) === true)
        return { kind: 'deny', reason: 'refused by test' };
      if (p.tool.kind === 'read') return { kind: 'allow' };
      return { kind: 'ask', reason: 'the test asks', canRemember: true };
    },
    remember: (p: PlannedCall) => void g.remembered.push(p),
  };
  return g;
}

export const fakeWorkspace: WorkspaceLike = {
  root: '/work',
  prepare: async () => undefined,
  isProtectedPath: () => false,
  isProtectedFile: () => false,
  resolve: async (input) => ({ ok: true, input, abs: input, real: input, inside: true, flags: [] }),
};

export interface Scenario {
  backend: ScriptedBackend;
  tools: Tool<Record<string, unknown>>[];
  gate: ReturnType<typeof askGate>;
  records: SessionRecord[];
  /** The runtimes this scenario made (one per compose). */
  states: AgentState[];
  /** What `store.scenario` takes. */
  make: (req: ComposeRequest) => Partial<FakeRuntimeOptions>;
}

/** A real loop for a session: the approver is the one the SERVER gave (that is what is under test). */
export function scenario(
  steps: Step[],
  tools: Tool<Record<string, unknown>>[] = [],
  o: { limits?: Partial<Limits>; secret?: string; gate?: ReturnType<typeof askGate> } = {},
): Scenario {
  const backend = scripted(steps);
  const gate = o.gate ?? askGate();
  const records: SessionRecord[] = [];
  const states: AgentState[] = [];
  const limits = { ...DEFAULT_LIMITS, ...o.limits };
  return {
    backend,
    tools,
    gate,
    records,
    states,
    make: (req) => ({
      redact: createRedactor(o.secret !== undefined ? [o.secret] : []),
      deps: {
        backend,
        tools: new ToolRegistry(tools),
        gate,
        approver: req.approver,
        limits,
        redact: createRedactor(o.secret !== undefined ? [o.secret] : []),
        systemPrompt: 'SYSTEM PROMPT',
        context: {
          workspace: fakeWorkspace,
          cwd: '/work',
          checkpoint: {
            beforeWrite: async () => {},
            afterWrite: async () => {},
            noteDirCreated: () => {},
            noteShell: () => {},
          },
          limits,
          env: { passthrough: [] },
        },
        sink: { append: (r: SessionRecord) => void records.push(r) },
      } as unknown as Partial<AgentDeps>,
    }),
  };
}

// --------------------------------------------------------------------------------------------- reading the wire

export interface Wire {
  method?: string;
  id?: unknown;
  params?: Record<string, unknown>;
}

/** The notifications of one session (or of all), in the order they were written. */
export function notes(rig: Rig, sessionId?: string, method?: string): Record<string, unknown>[] {
  return rig.out
    .filter((m) => typeof m['method'] === 'string' && m['id'] === undefined)
    .map((m): Record<string, unknown> => ({
      ...(m['params'] as Record<string, unknown>),
      method: m['method'],
    }))
    .filter(
      (m) =>
        (sessionId === undefined || m['sessionId'] === sessionId) &&
        (method === undefined || m['method'] === method),
    );
}

export const methodsOf = (rig: Rig, sessionId: string): string[] =>
  notes(rig, sessionId).map((n) => n['method'] as string);

/** The `approval.request`s the server has asked so far. */
export function approvalRequests(rig: Rig): Wire[] {
  return rig.out.filter((m) => m['method'] === 'approval.request') as Wire[];
}

/** Answers one question under its JSON-RPC id, the way a client does. */
export function reply(rig: Rig, id: unknown, result: unknown): void {
  rig.peer.receive({ kind: 'line', text: JSON.stringify({ jsonrpc: '2.0', id, result }) });
}
