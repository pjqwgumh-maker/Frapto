// SPDX-License-Identifier: Apache-2.0
//
// Helpers for the compaction tests only (never imported by production code): a seeded generator of histories, an
// oracle for the tool_calls / tool pairing that does NOT use `repairHistory` (so the two definitions of "valid"
// check each other), and a scripted summariser backend.

import type {
  ChatBackend,
  ChatEvent,
  ChatMessage,
  ChatRequest,
  ToolCall,
  Usage,
} from '@frapto/relay-client';
import { wrapToolResult } from '../loop.js';

// ---------------------------------------------------------------- deterministic randomness

export interface Rng {
  readonly seed: number;
  next(): number;
  /** 0 .. n-1 */
  int(n: number): number;
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
  hex(len: number): string;
}

/** mulberry32: small, fast, and the same numbers on every machine. */
export function prng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return {
    seed: seed >>> 0,
    next,
    int,
    chance: (p) => next() < p,
    pick: (items) => items[int(items.length)]!,
    hex: (len) => Array.from({ length: len }, () => int(16).toString(16)).join(''),
  };
}

/** Runs `fn` for `count` seeds derived from `base`; a failure names the seed that reproduces it. */
export function forSeeds(base: number, count: number, fn: (rng: Rng, seed: number) => void): void {
  for (let i = 0; i < count; i++) {
    const seed = (base + Math.imul(i, 0x9e3779b1)) >>> 0;
    try {
      fn(prng(seed), seed);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const err = new Error(`seed=${seed} (iteration ${i} of base ${base}): ${msg}`);
      if (e instanceof Error && e.stack) err.stack = `${err.message}\n${e.stack}`;
      console.error(`PROPERTY FAILURE seed=${seed}`);
      throw err;
    }
  }
}

// ---------------------------------------------------------------- messages

export const user = (content: string): ChatMessage => ({ role: 'user', content });
export const assistant = (content: string | null, calls: ToolCall[] = []): ChatMessage =>
  calls.length > 0
    ? { role: 'assistant', content, toolCalls: calls }
    : { role: 'assistant', content };
export const call = (id: string, name = 'read_file', args: unknown = {}): ToolCall => ({
  id,
  name,
  argsJson: JSON.stringify(args),
});
export const result = (
  c: ToolCall,
  body = 'ok',
  isError = false,
  boundary = '0123456789abcdef',
): ChatMessage => ({
  role: 'tool',
  toolCallId: c.id,
  content: wrapToolResult(c.name, c.id, body, isError, boundary),
});

/** A text of about `tokens` estimated tokens (four characters each). */
export const words = (tokens: number, tag = 'w'): string =>
  `${tag} ` + 'lorem '.repeat(Math.max(0, Math.round((tokens * 4 - tag.length - 1) / 6)));

// ---------------------------------------------------------------- an oracle that does not use repairHistory

/**
 * Problems with the pairing of a history, found by a plain scan: every assistant tool call has exactly one `tool`
 * message, directly after its assistant message (before any other kind of message), no result without a call, no
 * id twice. An empty list means paired. `allowOpenAtEnd` accepts a history that ends in the middle of a group.
 */
export function pairingProblems(h: readonly ChatMessage[], allowOpenAtEnd = false): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  let open: string[] = [];
  h.forEach((m, i) => {
    if (m.role === 'tool') {
      const k = open.indexOf(m.toolCallId);
      if (k < 0) problems.push(`#${i}: result ${m.toolCallId} nobody asked for`);
      else open.splice(k, 1);
      return;
    }
    if (open.length > 0) {
      problems.push(`#${i}: ${open.join(',')} still open before a ${m.role} message`);
      open = [];
    }
    if (m.role === 'assistant' && m.toolCalls) {
      for (const c of m.toolCalls) {
        if (seen.has(c.id)) problems.push(`#${i}: id ${c.id} used twice`);
        seen.add(c.id);
      }
      open = m.toolCalls.map((c) => c.id);
    }
  });
  if (open.length > 0 && !allowOpenAtEnd) problems.push(`end: ${open.join(',')} still open`);
  return problems;
}

/** What a model call needs: pairing, starts with a user message, no system message. */
export function shapeProblems(h: readonly ChatMessage[], allowOpenAtEnd = false): string[] {
  const p = pairingProblems(h, allowOpenAtEnd);
  if (h.length === 0) p.push('empty');
  else if (h[0]!.role !== 'user') p.push(`starts with ${h[0]!.role}`);
  if (h.some((m) => m.role === 'system')) p.push('has a system message');
  return p;
}

// ---------------------------------------------------------------- generator

export interface GeneratedHistory {
  history: ChatMessage[];
  /** The last user message (the turn that is, or was just, running). */
  currentTurnUserIndex: number;
  end: 'complete' | 'in_flight' | 'pending_user';
}

const TOOL_NAMES = ['read_file', 'write_file', 'edit_file', 'run_command', 'grep'] as const;

/**
 * A well-formed history: turns of (user, groups of assistant tool calls with their results, final answer). The last
 * turn may be complete, stop after tool results (in flight) or consist of the user message only (pending).
 * Sizes vary from a few tokens to a few hundred so that cut positions are interesting.
 */
export function genHistory(
  rng: Rng,
  o: { maxTurns?: number; maxGroups?: number; end?: GeneratedHistory['end']; prefix?: string } = {},
): GeneratedHistory {
  const turns = 1 + rng.int(o.maxTurns ?? 6);
  const history: ChatMessage[] = [];
  let n = 0;
  let boundaryN = 0;
  let lastUser = 0;
  const body = (): string => words(1 + rng.int(rng.chance(0.15) ? 600 : 60), 'b');
  for (let t = 1; t <= turns; t++) {
    const last = t === turns;
    lastUser = history.length;
    history.push(user(`U${t} ` + body()));
    const end = o.end ?? rng.pick(['complete', 'complete', 'in_flight', 'pending_user'] as const);
    if (last && end === 'pending_user') return { history, currentTurnUserIndex: lastUser, end };
    const groups = rng.int((o.maxGroups ?? 4) + 1);
    for (let g = 0; g < groups; g++) {
      const k = 1 + rng.int(3);
      const calls: ToolCall[] = [];
      for (let j = 0; j < k; j++) {
        const name = rng.pick(TOOL_NAMES);
        const id = `${o.prefix ?? ''}c${++n}`;
        const args =
          name === 'write_file' || name === 'edit_file'
            ? { path: `src/f${rng.int(8)}.ts`, content: 'x'.repeat(rng.int(40)) }
            : { path: `src/f${rng.int(8)}.ts` };
        calls.push(call(id, name, args));
      }
      history.push(assistant(rng.chance(0.5) ? 'a ' + body() : '', calls));
      const order = calls.map((_, i) => i);
      if (rng.chance(0.3)) order.reverse();
      for (const i of order) {
        const c = calls[i]!;
        const b = (++boundaryN).toString(16).padStart(16, '0');
        history.push(result(c, 'r ' + body(), rng.chance(0.15), b));
      }
      if (last && end === 'in_flight' && g === groups - 1) {
        return { history, currentTurnUserIndex: lastUser, end };
      }
    }
    history.push(assistant('A' + t + ' ' + body()));
  }
  return { history, currentTurnUserIndex: lastUser, end: 'complete' };
}

// ---------------------------------------------------------------- scripted summariser

export type SummarizerStep =
  | string
  | {
      text: string;
      finishReason?: 'stop' | 'length' | 'content_filter' | 'error' | 'other';
      usage?: Usage | null;
      partial?: boolean;
      error?: { type: string; message: string };
    }
  | { throw: unknown }
  | { hang: 'until-abort' | 'ignore-abort' }
  | { chunks: AsyncIterable<string> | Iterable<string>; finishReason?: 'stop' | 'length' }
  | ((req: ChatRequest, signal: AbortSignal) => AsyncIterable<ChatEvent>);

export interface ScriptedSummarizer extends ChatBackend {
  requests: ChatRequest[];
  signals: AbortSignal[];
  calls(): number;
}

/** A backend that plays one step per call (the last one repeats). Requests are snapshotted. */
export function scriptedSummarizer(steps: SummarizerStep[]): ScriptedSummarizer {
  const requests: ChatRequest[] = [];
  const signals: AbortSignal[] = [];
  let n = 0;
  return {
    requests,
    signals,
    calls: () => n,
    stream(req, signal) {
      requests.push(structuredClone(req));
      signals.push(signal);
      const step = steps[Math.min(n, steps.length - 1)]!;
      n++;
      if (typeof step === 'function') return step(req, signal);
      return (async function* (): AsyncGenerator<ChatEvent> {
        if (typeof step === 'string' || 'text' in step) {
          const s = typeof step === 'string' ? { text: step } : step;
          yield { type: 'meta', meta: {} };
          if (s.text !== '') yield { type: 'text', delta: s.text };
          yield {
            type: 'done',
            finishReason: s.finishReason ?? 'stop',
            toolCalls: [],
            ...(s.usage === null
              ? {}
              : { usage: s.usage ?? { promptTokens: 1000, completionTokens: 200 } }),
            partial: s.partial ?? false,
            ...(s.error ? { error: s.error } : {}),
          };
          return;
        }
        if ('throw' in step) throw step.throw;
        if ('hang' in step) {
          if (step.hang === 'ignore-abort') await new Promise<void>(() => {});
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
          const e = new Error('aborted');
          e.name = 'AbortError';
          throw e;
        }
        for await (const c of step.chunks) yield { type: 'text', delta: c };
        yield {
          type: 'done',
          finishReason: step.finishReason ?? 'stop',
          toolCalls: [],
          usage: { promptTokens: 1000, completionTokens: 200 },
          partial: false,
        };
      })();
    },
  };
}

export function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}
