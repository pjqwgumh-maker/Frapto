// SPDX-License-Identifier: Apache-2.0
//
// Helpers for the tests of compaction inside the agent loop only (never imported by production code): a harness
// that runs `runTurn` against a scripted model AND a scripted summariser (told apart by the summariser's system
// prompt), a session sink that can fail on demand, checks of the two promises the loop makes ("the history is
// valid after every path", "compaction events are paired and never inside a tool group") and history builders.

import type {
  ChatBackend,
  ChatEvent,
  ChatMessage,
  ChatRequest,
  ToolCall,
} from '@frapto/relay-client';
import { expect } from 'vitest';
import { DEFAULT_LIMITS, type Limits } from '../limits.js';
import { runTurn } from '../loop.js';
import { createRedactor, type Redactor } from '../redact.js';
import { ToolRegistry } from '../tools/registry.js';
import type {
  ActionSummary,
  AgentDeps,
  AgentEvent,
  AgentState,
  Approver,
  Decision,
  PermissionGate,
  PlannedCall,
  SessionRecord,
  StopReason,
  Tool,
  ToolContext,
  ToolOutput,
  WorkspaceLike,
} from '../types.js';
import { defaultContextSettings, type ContextSettings } from './settings.js';
import { SUMMARIZER_SYSTEM_PROMPT } from './summarizer.js';
import {
  assistant,
  call,
  pairingProblems,
  result,
  scriptedSummarizer,
  shapeProblems,
  user,
  words,
  type ScriptedSummarizer,
  type SummarizerStep,
} from './testkit.js';

export { assistant, call, result, user, words };
export type { SummarizerStep };

export const SECRET = 'zz-registered-secret-value-1';

/** A summary that passes `validateSummary` (four sections, long enough, no marker line). */
export const GOOD_SUMMARY = [
  'Goal: make the parser accept trailing commas.',
  'State: src/parser.ts was edited and its tests pass.',
  'Decisions: the public API stays as it is.',
  'Open items: update the docs.',
].join('\n');

// ---------------------------------------------------------------- the scripted main model

export type Step =
  | ChatEvent[]
  | { events: ChatEvent[]; thenThrow: unknown }
  | { events: ChatEvent[]; hang: 'ignore-abort' | 'until-abort' }
  | ((req: ChatRequest, signal: AbortSignal) => AsyncIterable<ChatEvent>);

export interface ScriptedMain extends ChatBackend {
  requests: ChatRequest[];
  calls(): number;
}

export function scripted(steps: Step[]): ScriptedMain {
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
          if ('thenThrow' in step) throw step.thenThrow;
          if (step.hang === 'ignore-abort') await new Promise<never>(() => {});
          await new Promise<void>((_, reject) => {
            const fail = () => reject(new DOMException('aborted', 'AbortError'));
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
export const answer = (
  t: string,
  usage?: { promptTokens: number; completionTokens: number },
): ChatEvent[] => [
  { type: 'meta', meta: { requestId: 'r1' } },
  text(t),
  doneEv({ ...(usage ? { usage } : {}) }),
];
export const toolRound = (
  calls: ToolCall[],
  usage?: { promptTokens: number; completionTokens: number },
): ChatEvent[] => [
  doneEv({ finishReason: 'tool_calls', toolCalls: calls, ...(usage ? { usage } : {}) }),
];

export function makeTool(
  name: string,
  o: {
    kind?: Tool['kind'];
    trust?: Tool['trust'];
    parameters?: Record<string, unknown>;
    run?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutput>;
    describe?: (args: Record<string, unknown>) => Promise<ActionSummary>;
  } = {},
): Tool<Record<string, unknown>> & { runs: number } {
  const t = {
    runs: 0,
    name,
    description: `the ${name} tool`,
    parameters: o.parameters ?? { type: 'object', properties: {} },
    kind: o.kind ?? 'read',
    trust: o.trust ?? 'local',
    parse: (a: unknown) => a as Record<string, unknown>,
    describe: o.describe ?? (async () => ({ summary: `${name}()`, paths: [] })),
    async run(args: Record<string, unknown>, ctx: ToolContext) {
      t.runs++;
      return o.run ? o.run(args, ctx) : { content: `${name} ok` };
    },
  };
  return t;
}

/** A read tool whose n-th result has `sizes[n]` tokens (the last size repeats). */
export function sizedTool(name: string, sizes: number[]): ReturnType<typeof makeTool> {
  let n = 0;
  return makeTool(name, {
    run: async () => ({ content: words(sizes[Math.min(n++, sizes.length - 1)]!, 'r') }),
  });
}

const workspace: WorkspaceLike = {
  root: '/work',
  prepare: async () => undefined,
  isProtectedPath: () => false,
  isProtectedFile: () => false,
  resolve: async (input) => ({
    ok: true,
    input,
    abs: input,
    real: input,
    inside: true,
    flags: [],
  }),
};

// ---------------------------------------------------------------- settings and histories

/**
 * A 2000 token window: the trigger is at 1600 estimated tokens, the hard limit at 1900, the newest 300 tokens are
 * kept, a summary may use 150 (and is held to 225), a result has to fit in 1200 (60% of the window).
 */
export function cx(over: Partial<ContextSettings> = {}): ContextSettings {
  return defaultContextSettings({
    windowTokens: 2000,
    keepRecentTokens: 300,
    summaryMaxTokens: 150,
    summarizerInputTokens: 1500,
    minGrowthTokens: 100,
    summarizerTimeoutMs: 5000,
    ...over,
  });
}

/** Four plain messages of about 440 tokens each: 1760 tokens, with the next request over the trigger. */
export function bigHistory(tag = '', each = 436): ChatMessage[] {
  return [
    user(`${tag}U1 ` + words(each, 'u1')),
    assistant(`${tag}A1 ` + words(each, 'a1')),
    user(`${tag}U2 ` + words(each, 'u2')),
    assistant(`${tag}A2 ` + words(each, 'a2')),
  ];
}

/** A small valid history of `n` messages (user, assistant, ...) of about `tokens` each. */
export function plainHistory(n: number, tokens: number): ChatMessage[] {
  return Array.from({ length: n }, (_, i) =>
    i % 2 === 0 ? user(words(tokens, `u${i}`)) : assistant(words(tokens, `a${i}`)),
  );
}

// ---------------------------------------------------------------- the harness

export interface KitOptions {
  main: Step[];
  sum?: SummarizerStep[];
  settings?: Partial<ContextSettings> | null;
  history?: ChatMessage[];
  tools?: Tool[];
  limits?: Partial<Limits>;
  gate?: PermissionGate;
  approver?: Approver;
  state?: Partial<AgentState>;
  redact?: Redactor;
  /** Throw from the sink for records this returns true for. */
  failOn?: (r: SessionRecord) => boolean;
  /** Called with every record before it is stored (and before `failOn` is asked). */
  onRecord?: (r: SessionRecord) => void;
  systemPrompt?: string;
  sink?: boolean;
}

export interface Kit {
  deps: AgentDeps;
  state: AgentState;
  events: AgentEvent[];
  records: SessionRecord[];
  main: ScriptedMain;
  sum: ScriptedSummarizer;
  gate: PermissionGate & { seen: { tainted: boolean }[]; planned: PlannedCall[] };
  approvals: Parameters<Approver['request']>[0][];
  run(userText?: string, signal?: AbortSignal): Promise<{ stopReason: StopReason }>;
  completed(): Extract<AgentEvent, { type: 'turn_completed' }>;
  ofType<T extends AgentEvent['type']>(t: T): Extract<AgentEvent, { type: T }>[];
  /** The compaction events in order, as strings like `started:auto`, `completed:summary`, `failed:budget>elided`. */
  compaction(): string[];
}

export function kit(o: KitOptions): Kit {
  const main = scripted(o.main);
  const sum = scriptedSummarizer(o.sum ?? [GOOD_SUMMARY]);
  const backend: ChatBackend = {
    stream: (req, signal) =>
      req.messages[0]?.content === SUMMARIZER_SYSTEM_PROMPT
        ? sum.stream(req, signal)
        : main.stream(req, signal),
  };
  const events: AgentEvent[] = [];
  const records: SessionRecord[] = [];
  const approvals: Parameters<Approver['request']>[0][] = [];
  const gate = {
    seen: [] as { tainted: boolean }[],
    planned: [] as PlannedCall[],
    decide: (p: PlannedCall, s: Readonly<AgentState>): Decision => {
      gate.seen.push({ tainted: s.tainted });
      gate.planned.push(p);
      return { kind: 'allow' };
    },
    remember: () => undefined,
  };
  const approver: Approver = o.approver ?? {
    async request(req) {
      approvals.push(req);
      return 'approve';
    },
  };
  const limits = { ...DEFAULT_LIMITS, ...o.limits };
  const deps: AgentDeps = {
    backend,
    model: 'frapto/auto',
    tools: new ToolRegistry(o.tools ?? []),
    gate: o.gate ?? gate,
    approver,
    limits,
    redact: o.redact ?? createRedactor([SECRET]),
    systemPrompt: o.systemPrompt ?? 'SYSTEM PROMPT',
    context: {
      workspace,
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
    ...(o.settings === null ? {} : { compaction: { settings: cx(o.settings ?? {}) } }),
    ...(o.sink === false
      ? {}
      : {
          sink: {
            append: (r: SessionRecord) => {
              o.onRecord?.(r);
              if (o.failOn?.(r) === true) throw new Error('disk full');
              records.push(structuredClone(r));
            },
          },
        }),
  };
  const state: AgentState = {
    history: [...(o.history ?? [])],
    turn: 0,
    totalTokens: 0,
    tainted: false,
    ...o.state,
  };
  const k: Kit = {
    deps,
    state,
    events,
    records,
    main,
    sum,
    gate,
    approvals,
    async run(userText = 'hello', signal = new AbortController().signal) {
      const start = events.length;
      const r = await runTurn(deps, state, userText, signal, (e) => void events.push(e));
      expectValidHistory(state.history);
      expectCompactionEvents(events.slice(start));
      return r;
    },
    completed() {
      const all = events.filter((e) => e.type === 'turn_completed');
      return all[all.length - 1]!;
    },
    ofType: (t) => events.filter((e) => e.type === t) as never,
    compaction: () => compactionTrace(events),
  };
  return k;
}

// ---------------------------------------------------------------- what must hold after every path

/** The history a model call needs: calls and results pair, no system message, no orphan, starts with a user message. */
export function expectValidHistory(history: readonly ChatMessage[]): void {
  expect(shapeProblems(history)).toEqual([]);
  // a history never ends on an assistant message that still asks for tools
  const last = history[history.length - 1];
  if (last?.role === 'assistant') expect(last.toolCalls ?? []).toEqual([]);
  expect(pairingProblems(history)).toEqual([]);
}

export function compactionTrace(events: readonly AgentEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type === 'compaction_started') out.push(`started:${e.reason}`);
    else if (e.type === 'compaction_completed') out.push(`completed:${e.method}`);
    else if (e.type === 'compaction_failed') out.push(`failed:${e.code}>${e.fallback}`);
  }
  return out;
}

/**
 * The event promises of compaction (see types.ts): every `compaction_started` is followed by exactly one
 * `compaction_completed` or `compaction_failed` before anything else of compaction; none appears while a tool call
 * is proposed and not yet completed; none appears after `turn_completed` or before `turn_started`.
 */
export function expectCompactionEvents(events: readonly AgentEvent[]): void {
  let started = false;
  const open = new Set<string>();
  let begun = false;
  for (const e of events) {
    if (e.type === 'turn_started') begun = true;
    if (e.type === 'tool_proposed') open.add(e.id);
    if (e.type === 'tool_completed') open.delete(e.id);
    if (
      e.type === 'compaction_started' ||
      e.type === 'compaction_completed' ||
      e.type === 'compaction_failed'
    ) {
      expect(begun, 'a compaction event before turn_started').toBe(true);
      expect([...open], `${e.type} inside a tool group`).toEqual([]);
    }
    if (e.type === 'compaction_started') {
      expect(started, 'compaction_started while another compaction is open').toBe(false);
      started = true;
    } else if (e.type === 'compaction_completed' || e.type === 'compaction_failed') {
      expect(started, `${e.type} without compaction_started`).toBe(true);
      started = false;
    } else if (e.type === 'turn_completed') {
      expect(started, 'compaction_started without an end').toBe(false);
    }
  }
  expect(started, 'compaction_started without an end').toBe(false);
}

export const flush = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

/** Lets the real event loop run until `cond()` holds (or gives up after a number of turns of it). */
export async function until(cond: () => boolean, rounds = 200): Promise<void> {
  for (let i = 0; i < rounds && !cond(); i++) await flush();
  expect(cond(), 'the awaited condition never came true').toBe(true);
}
