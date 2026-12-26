// SPDX-License-Identifier: Apache-2.0
//
// Context compaction as the agent loop runs it: when to start, what to do when it fails, how it is paid for and
// recorded, and the events that say what happened. `compact.ts` is the pure part (it never touches the state);
// this is the part that does.
//
// The promises, in the order the code keeps them:
//  - the history is only ever REPLACED by a new array, never edited, and only after the log took the record that
//    describes the change (a record that cannot be written means nothing changed);
//  - whatever the summariser does (fails, hangs, answers nonsense, asks for tools) the old history stays valid and
//    the turn either goes on with it or ends in a way that says why (`context_full` when it can no longer fit);
//  - what the summariser call cost is counted against the session budget, in every outcome;
//  - nothing here touches `state.tainted`: compaction cannot make a session look cleaner than it was;
//  - events never carry what the summariser said: the messages are fixed sentences.
//
// ESM note: this module is imported by `loop.ts` and imports `estimateTokens` from it; it is only used inside
// functions, never while the modules are being evaluated.

import { estimateTokens } from '../loop.js';
import { busyStates, brokenLogs } from '../turnstate.js';
import type {
  AgentDeps,
  AgentEvent,
  AgentState,
  ChatMessage,
  CompactionBook,
  CompactionFailCode,
  CompactionReason,
  HistoryTrace,
  SessionRecord,
  Usage,
} from '../types.js';
import { compactHistory } from './compact.js';
import { elideToolResults } from './elide.js';
import { ContextMeter, estimateHistoryTokens } from './meter.js';
import { MAX_AFTER_WINDOW, defaultContextSettings, type ContextSettings } from './settings.js';
import { isSaneCount } from './usage.js';

// ---------------------------------------------------------------- what is known about a state

const meters = new WeakMap<AgentState, ContextMeter>();

/** The meter of a state: what the relay last said a request of this history weighed. */
export function meterOf(state: AgentState): ContextMeter {
  let m = meters.get(state);
  if (m === undefined) {
    m = new ContextMeter();
    meters.set(state, m);
  }
  return m;
}

/**
 * Forget what is known about how big the history was. Call it after the history of a state was replaced from the
 * outside (a session that was loaded again, `/undo`): the meter would otherwise match an old observation to a new
 * history of the same length.
 */
export function forgetContextObservation(state: AgentState): void {
  meters.delete(state);
  delete state.compaction;
}

export function bookOf(state: AgentState): CompactionBook {
  return (state.compaction ??= { auto: 0 });
}

/** The trace of where messages came from, when it can be trusted: it must be exactly as long as the history. */
function traceOf(state: AgentState): HistoryTrace | undefined {
  const t = state.trace;
  if (t === undefined) return undefined;
  if (t.seqs.length !== state.history.length || t.turns.length !== state.history.length)
    return undefined;
  return t;
}

/**
 * The deps with their compaction settings checked again. Settings made by `defaultContextSettings` are valid, but
 * the type can be built by hand (a NaN window compacts on every call, an infinite one never does): settings that
 * do not pass are treated as no compaction at all, so the session behaves as it did before compaction existed.
 */
export function withValidSettings(deps: AgentDeps): AgentDeps {
  const cfg = deps.compaction;
  if (cfg === undefined) return deps;
  try {
    return { ...deps, compaction: { settings: defaultContextSettings(cfg.settings) } };
  } catch {
    const rest = { ...deps };
    delete rest.compaction;
    return rest;
  }
}

/** Tokens a request carries besides the history: the system prompt and the tool specs. */
export function reservedTokens(deps: AgentDeps): number {
  let n = estimateTokens(deps.systemPrompt);
  for (const spec of deps.tools.specs()) n += estimateTokens(JSON.stringify(spec));
  return n;
}

// ---------------------------------------------------------------- the host: what the loop lends

/** What a compaction needs from whoever runs it (a turn of the loop, or the manual command). */
export interface CompactionHost {
  deps: AgentDeps;
  state: AgentState;
  signal: AbortSignal;
  /** The turn the records belong to. */
  turn: number;
  emit(e: AgentEvent): void;
  /** Writes a record that decides nothing. A failure is the loop's business (it marks the log broken). */
  record(rec: SessionRecord): void;
  /** Writes a record the next step depends on: false when it could not be written (the log is then marked broken). */
  tryRecord(rec: SessionRecord): boolean;
  /** Says once that the log broke (an `error` event), when a failed `tryRecord` has not said so yet. */
  announceLogBroken(): void;
  /** Counts the cost of the summariser call; `withRecord` writes a `usage` record (a success is in its own record). */
  spend(usage: Usage, withRecord: boolean): void;
  /** The user message of the turn in progress: it stays word for word. Undefined outside a turn. */
  currentUser?: ChatMessage;
  /** A compaction (of any kind) succeeded. */
  compacted(): void;
}

export type Verdict = { stop?: undefined } | { stop: 'aborted' | 'log_broken' | 'context_full' };
const CONTINUE: Verdict = {};

// ---------------------------------------------------------------- sentences

const MESSAGES: Record<CompactionFailCode, string> = {
  nothing_to_compact: 'There is nothing old enough to summarise.',
  summarizer_failed: 'The summary could not be written (the model call failed).',
  summarizer_timeout: 'The summary took too long and was given up.',
  summary_invalid: 'The summary did not pass the checks and was not used.',
  summary_ineffective: 'The summary would not make the history smaller, so it was not used.',
  aborted: 'The compaction was stopped.',
  disabled: 'Compaction is switched off.',
  budget: 'The session token budget is too small for a summary.',
  log_failed: 'The session log could not take the record, so nothing was changed.',
  context_full:
    'The conversation no longer fits the context of the model and could not be shortened.',
};

/** The fixed instructions of the summariser (about 600 tokens) and the lines around the data. */
const SUMMARIZER_OVERHEAD_TOKENS = 800;

/** The usage that reaches this module has been cleaned by `compactHistory`; this is the last check before it is written. */
const clampTokens = (n: number): number => (isSaneCount(n) ? n : 0);

type Fallback = 'continued' | 'elided' | 'stopped';

function fail(
  h: CompactionHost,
  reason: CompactionReason,
  code: CompactionFailCode,
  fallback: Fallback,
  usage?: Usage,
): void {
  h.emit({
    type: 'compaction_failed',
    reason,
    code,
    message: MESSAGES[code],
    fallback,
    ...(usage !== undefined &&
    clampTokens(usage.promptTokens) + clampTokens(usage.completionTokens) > 0
      ? { usage: { ...usage } }
      : {}),
  });
}

const nowIso = (deps: AgentDeps): string => (deps.now?.() ?? new Date()).toISOString();

// ---------------------------------------------------------------- one summary

type Attempt =
  { ok: true } | { ok: false; code: CompactionFailCode; stop?: 'aborted' | 'log_broken' };

/**
 * One try at replacing the old part of the history by a summary. Emits `compaction_started` and exactly one of
 * `compaction_completed` / `compaction_failed`. `fallbackFor` says what happens after a failure (it is part of the
 * event, so it is known before the failure is announced).
 */
async function summarise(
  h: CompactionHost,
  s: ContextSettings,
  o: {
    reason: CompactionReason;
    estimate: number;
    reserved: number;
    focus?: string;
    fallbackFor: (code: CompactionFailCode) => Fallback;
  },
): Promise<Attempt> {
  const { deps, state } = h;
  h.emit({ type: 'compaction_started', reason: o.reason, beforeTokens: Math.round(o.estimate) });
  // a manual compaction never ends anything: after a failure the session is as it was
  const stopped: Fallback = o.reason === 'manual' ? 'continued' : 'stopped';
  const failed = (
    code: CompactionFailCode,
    stop?: 'aborted' | 'log_broken',
    usage?: Usage,
  ): Attempt => {
    fail(h, o.reason, code, stop !== undefined ? stopped : o.fallbackFor(code), usage);
    return { ok: false, code, ...(stop !== undefined ? { stop } : {}) };
  };

  // the budget: a summary that the session cannot pay for is not asked for
  const historyTokens = estimateHistoryTokens(state.history);
  const needed = Math.min(s.summarizerInputTokens, historyTokens) + SUMMARIZER_OVERHEAD_TOKENS;
  if (deps.limits.sessionTokenBudget - state.totalTokens < needed) return failed('budget');

  let currentTurnUserIndex: number | undefined;
  if (h.currentUser !== undefined) {
    currentTurnUserIndex = state.history.lastIndexOf(h.currentUser);
    // the request of this turn is not where it should be: losing it silently is worse than not compacting
    if (currentTurnUserIndex < 0) return failed('nothing_to_compact');
  }
  const trace = traceOf(state);
  const out = await compactHistory({
    backend: deps.backend,
    settings: s,
    model: deps.model,
    history: state.history,
    redact: deps.redact,
    signal: h.signal,
    reservedTokens: o.reserved,
    ...(currentTurnUserIndex !== undefined ? { currentTurnUserIndex } : {}),
    ...(state.summary !== undefined ? { previous: state.summary } : {}),
    ...(o.focus !== undefined ? { focus: o.focus } : {}),
    ...(trace !== undefined ? { turns: trace.turns } : {}),
  });

  if (!out.ok) {
    const u = out.usage;
    if (u !== undefined) {
      h.spend(u, clampTokens(u.promptTokens) + clampTokens(u.completionTokens) > 0);
    }
    if (out.code === 'aborted') return failed('aborted', 'aborted', u);
    return failed(out.code, undefined, u);
  }

  const r = out.result;
  // the call is paid for even if the result is not used; its cost is in the compaction record, not a usage record
  h.spend(r.usage, false);
  if (h.signal.aborted) return failed('aborted', 'aborted', r.usage);

  const rec: SessionRecord = {
    type: 'compaction',
    turn: h.turn,
    ts: nowIso(deps),
    method: 'summary',
    summary: r.summary,
    boundary: r.boundary,
    usage: {
      promptTokens: clampTokens(r.usage.promptTokens),
      completionTokens: clampTokens(r.usage.completionTokens),
      estimated: r.usage.estimated === true,
    },
  };
  if (trace !== undefined) {
    const pinned = new Set(r.pinned);
    let covers = 0;
    for (let i = 0; i < r.cut; i++) if (!pinned.has(i)) covers = Math.max(covers, trace.seqs[i]!);
    rec.coversThroughSeq = covers;
    rec.keepSeqs = r.pinned.map((i) => trace.seqs[i]!);
    rec.messageCount = trace.nextSeq - 1;
  }
  // the record first: when the log cannot take it, nothing has changed
  if (!h.tryRecord(rec)) {
    fail(h, o.reason, 'log_failed', stopped, r.usage);
    h.announceLogBroken();
    return { ok: false, code: 'log_failed', stop: 'log_broken' };
  }

  state.history = r.history;
  if (trace !== undefined) {
    state.trace = {
      nextSeq: trace.nextSeq,
      seqs: [0, ...r.pinned.map((i) => trace.seqs[i]!), ...trace.seqs.slice(r.cut)],
      turns: [
        r.summary.coversThroughTurn,
        ...r.pinned.map((i) => trace.turns[i]!),
        ...trace.turns.slice(r.cut),
      ],
    };
  } else {
    delete state.trace;
  }
  state.summary = r.summary;
  meterOf(state).reset();
  const book = bookOf(state);
  book.lastAtTokens = r.afterTokens;
  delete book.failedAtTokens;
  h.compacted();
  h.emit({
    type: 'compaction_completed',
    reason: o.reason,
    method: 'summary',
    // the same "before" as in `compaction_started` (what the request was estimated at, from the relay's report when
    // there is one); `afterTokens` is the estimate of the new history
    beforeTokens: Math.round(o.estimate),
    afterTokens: r.afterTokens,
    replacedMessages: r.replacedMessages,
    generation: r.summary.generation,
    usage: { ...r.usage },
  });
  return { ok: true };
}

// ---------------------------------------------------------------- elision

/**
 * The step before giving up: the bodies of the oldest tool results are cut. Emits its own started/end pair. True
 * when the history was changed and now fits; false (history untouched) when it did not help or could not be recorded.
 */
function elide(
  h: CompactionHost,
  s: ContextSettings,
  o: { reason: CompactionReason; estimate: number },
): { ok: true } | { ok: false; stop?: 'log_broken' } {
  const { deps, state } = h;
  const window = s.windowTokens;
  h.emit({ type: 'compaction_started', reason: o.reason, beforeTokens: Math.round(o.estimate) });
  const history = state.history;
  const histTokens = estimateHistoryTokens(history);
  // how much has to go: down to the share a summary would leave, and for a refusal by the model at least 40%
  const mustSave =
    o.reason === 'overflow'
      ? Math.max(o.estimate - MAX_AFTER_WINDOW * window, 0.4 * histTokens)
      : o.estimate - MAX_AFTER_WINDOW * window;
  const r = elideToolResults(history, {
    keepRecentTokens: s.keepRecentTokens,
    targetTokens: Math.max(0, histTokens - mustSave),
  });
  const after = o.estimate - (histTokens - r.afterTokens);
  const fits = o.reason === 'overflow' || after < s.hardRatio * window;
  if (r.elided === 0 || !fits) {
    fail(h, o.reason, 'context_full', 'stopped');
    return { ok: false };
  }
  const trace = traceOf(state);
  const rec: SessionRecord = {
    type: 'compaction',
    turn: h.turn,
    ts: nowIso(deps),
    method: 'elision',
    usage: { promptTokens: 0, completionTokens: 0, estimated: false },
  };
  if (trace !== undefined) {
    const seqs: number[] = [];
    // a result the loader made up (seq 0: the placeholder of an interrupted call) is made up again, never replayed
    for (let i = 0; i < history.length; i++)
      if (r.history[i] !== history[i] && trace.seqs[i]! > 0) seqs.push(trace.seqs[i]!);
    rec.elideSeqs = seqs;
    rec.messageCount = trace.nextSeq - 1;
  }
  if (!h.tryRecord(rec)) {
    fail(h, o.reason, 'log_failed', 'stopped');
    h.announceLogBroken();
    return { ok: false, stop: 'log_broken' };
  }
  state.history = r.history;
  meterOf(state).reset();
  const book = bookOf(state);
  book.lastAtTokens = after;
  h.compacted();
  h.emit({
    type: 'compaction_completed',
    reason: o.reason,
    method: 'elision',
    beforeTokens: Math.round(o.estimate),
    afterTokens: Math.round(after),
    replacedMessages: r.elided,
    generation: state.summary?.generation ?? 0,
    usage: { promptTokens: 0, completionTokens: 0 },
  });
  return { ok: true };
}

// ---------------------------------------------------------------- the entry points of the loop

/**
 * Before a model call: compacts when the next request is estimated above the trigger (and the cool-down and the
 * per-turn limit allow it), and when the estimate is above the hard limit falls back to cutting tool results, then
 * to stopping. Silent when there is nothing to do.
 */
export async function compactBeforeCall(h: CompactionHost): Promise<Verdict> {
  const cfg = h.deps.compaction;
  if (cfg === undefined) return CONTINUE;
  const s = cfg.settings;
  if (!s.autoCompact) return CONTINUE;
  const { state } = h;
  const reserved = reservedTokens(h.deps);
  const est = meterOf(state).estimateNext(state.history, reserved);
  if (est <= s.triggerRatio * s.windowTokens) return CONTINUE;
  const hard = s.hardRatio * s.windowTokens;
  const book = bookOf(state);
  const base = Math.max(book.failedAtTokens ?? -Infinity, book.lastAtTokens ?? -Infinity);
  const cooling = est < base + s.minGrowthTokens;
  const capped = book.auto >= s.maxAutoPerTurn;
  if (!cooling && !capped) {
    book.auto++;
    const a = await summarise(h, s, {
      reason: 'auto',
      estimate: est,
      reserved,
      fallbackFor: () => (est >= hard ? 'elided' : 'continued'),
    });
    if (a.ok) return CONTINUE;
    if (a.stop !== undefined) return { stop: a.stop };
    // no automatic retry before the history has grown
    if (a.code !== 'aborted') book.failedAtTokens = est;
  }
  if (est < hard) return CONTINUE;
  const e = elide(h, s, { reason: 'auto', estimate: est });
  if (e.ok) return CONTINUE;
  return { stop: e.stop ?? 'context_full' };
}

/**
 * The model refused the request as too big: compact now whatever the trigger and the cool-down say. 'compacted'
 * means the caller may send the request once more; anything else ends the turn.
 */
export async function compactAfterOverflow(
  h: CompactionHost,
): Promise<{ done: true } | { done: false; stop: 'aborted' | 'log_broken' | 'context_full' }> {
  const cfg = h.deps.compaction;
  if (cfg === undefined) return { done: false, stop: 'context_full' };
  const s = cfg.settings;
  const { state } = h;
  const reserved = reservedTokens(h.deps);
  const est = meterOf(state).estimateNext(state.history, reserved);
  if (!s.autoCompact) {
    h.emit({ type: 'compaction_started', reason: 'overflow', beforeTokens: Math.round(est) });
    fail(h, 'overflow', 'disabled', 'stopped');
    return { done: false, stop: 'context_full' };
  }
  const a = await summarise(h, s, {
    reason: 'overflow',
    estimate: est,
    reserved,
    fallbackFor: (code) => (code === 'nothing_to_compact' ? 'stopped' : 'elided'),
  });
  if (a.ok) return { done: true };
  if (a.stop !== undefined) return { done: false, stop: a.stop };
  if (a.code === 'nothing_to_compact') return { done: false, stop: 'context_full' };
  const e = elide(h, s, { reason: 'overflow', estimate: est });
  if (e.ok) return { done: true };
  return { done: false, stop: e.stop ?? 'context_full' };
}

// ---------------------------------------------------------------- the manual command

export interface ManualOptions {
  signal: AbortSignal;
  emit: (e: AgentEvent) => void;
  /** What the user typed after /compact: a request, passed to the summariser as the user's own words. */
  focus?: string;
}

export type ManualResult =
  { status: 'compacted' } | { status: 'busy' } | { status: 'failed'; code: CompactionFailCode };

/**
 * `/compact`: one summary of the history of an idle session. It is not a turn (no `turn_started`, the turn number
 * does not move), it ignores the cool-down and the per-turn limit, and it never falls back to cutting tool results:
 * the user asked for a summary. Returns `busy` (and does nothing) while a turn runs.
 */
export async function runCompaction(
  rawDeps: AgentDeps,
  state: AgentState,
  o: ManualOptions,
): Promise<ManualResult> {
  const deps = withValidSettings(rawDeps);
  if (busyStates.has(state)) return { status: 'busy' };
  busyStates.add(state);
  try {
    const safeEmit = (e: AgentEvent): void => {
      try {
        o.emit(e);
      } catch (err) {
        try {
          deps.onConsumerError?.(err, e);
        } catch {
          /* the report must not throw either */
        }
      }
    };
    const logBroken = (): boolean => deps.sink !== undefined && brokenLogs.get(state) === deps.sink;
    const tryRecord = (rec: SessionRecord): boolean => {
      if (deps.sink === undefined) return true;
      if (logBroken()) return false;
      try {
        deps.sink.append(rec);
        return true;
      } catch {
        brokenLogs.set(state, deps.sink);
        return false;
      }
    };
    const host: CompactionHost = {
      deps,
      state,
      signal: o.signal,
      turn: state.turn,
      emit: safeEmit,
      record: (rec) => void tryRecord(rec),
      tryRecord,
      announceLogBroken: () => {},
      spend: (u, withRecord) => {
        const p = clampTokens(u.promptTokens);
        const c = clampTokens(u.completionTokens);
        state.totalTokens += p + c;
        if (withRecord) {
          tryRecord({
            type: 'usage',
            turn: state.turn,
            promptTokens: p,
            completionTokens: c,
            estimated: u.estimated === true,
          });
        }
      },
      compacted: () => {},
    };
    const reserved = reservedTokens(deps);
    const est = meterOf(state).estimateNext(state.history, reserved);
    const cfg = deps.compaction;
    if (cfg === undefined) {
      safeEmit({ type: 'compaction_started', reason: 'manual', beforeTokens: Math.round(est) });
      fail(host, 'manual', 'disabled', 'continued');
      return { status: 'failed', code: 'disabled' };
    }
    if (logBroken()) {
      safeEmit({ type: 'compaction_started', reason: 'manual', beforeTokens: Math.round(est) });
      fail(host, 'manual', 'log_failed', 'continued');
      return { status: 'failed', code: 'log_failed' };
    }
    const a = await summarise(host, cfg.settings, {
      reason: 'manual',
      estimate: est,
      reserved,
      ...(o.focus !== undefined ? { focus: o.focus } : {}),
      fallbackFor: () => 'continued',
    });
    return a.ok ? { status: 'compacted' } : { status: 'failed', code: a.code };
  } finally {
    busyStates.delete(state);
  }
}
