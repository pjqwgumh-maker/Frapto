// SPDX-License-Identifier: Apache-2.0
//
// Compaction: replace the old part of a history by a summary the model wrote, and say exactly what happened.
//
// What this module guarantees, whatever the summariser does (it is untrusted and may fail in any way):
//  - the input history is never changed; the result is either a NEW valid history of the shape
//    `[summary, ...pinned request, ...the untouched tail]`, or a failure code and the usage that was spent;
//  - tool calls and their results are never separated (the cut comes from `planCut`, and the result is checked
//    with `isValidHistory` before it is returned);
//  - secrets are redacted before anything is sent to the summariser, and in what comes back;
//  - the summary is data: validated, sanitised, fenced with a boundary no text can reproduce (`message.ts`);
//  - the result is smaller (`afterTokens` is at most 60% of the window and at most 80% of `beforeTokens`), or
//    it is refused (`summary_ineffective`);
//  - a summariser that hangs, ignores the abort signal or streams without end is abandoned.

import { estimateTokens } from '../loop.js';
import type { ChatEvent, ChatRequest } from '@frapto/relay-client';
import type { ChatBackend, ChatMessage, Usage } from '../types.js';
import { estimateHistoryTokens } from './meter.js';
import {
  isSummaryMessage,
  makeSummaryMessage,
  parseSummaryMessage,
  parseToolResult,
  MAX_SUMMARY_FILES,
  MAX_SUMMARY_PATH_CHARS,
  type SummaryState,
} from './message.js';
import { isValidHistory, planCut, type CutPlan } from './select.js';
import { shapeTranscript } from './shape.js';
import { MAX_AFTER_WINDOW, type ContextSettings } from './settings.js';
import { buildSummarizerRequest, validateSummary, type SummaryRejection } from './summarizer.js';
import { escapeForDisplay, sanitizeForTerminal } from '../terminal.js';

export type CompactFailure =
  | 'nothing_to_compact'
  | 'summarizer_failed'
  | 'summarizer_timeout'
  | 'summary_invalid'
  | 'summary_ineffective'
  | 'aborted';

export interface CompactResult {
  history: ChatMessage[];
  summary: SummaryState;
  /** Messages that are gone from the history (the pinned request stays). */
  replacedMessages: number;
  /** Estimates, both including `reservedTokens`. */
  beforeTokens: number;
  afterTokens: number;
  usage: Usage;
  method: 'summary';
  /** The boundary the summary message was written with; keep it to write the same bytes again. */
  boundary: string;
  /** Where the history was cut (the index of the first message kept as it was) and which earlier messages stayed. */
  cut: number;
  pinned: number[];
}

export type CompactOutcome =
  | { ok: true; result: CompactResult }
  | { ok: false; code: CompactFailure; usage?: Usage; rejection?: SummaryRejection };

export interface CompactOptions {
  backend: ChatBackend;
  settings: ContextSettings;
  /** The route of the conversation: used for the summary when `settings.summarizerRoute` is not set. */
  model: string;
  history: readonly ChatMessage[];
  /** Applied to everything sent to the summariser and to what comes back. */
  redact: (text: string) => string;
  signal: AbortSignal;
  /** What a request carries besides the history (system prompt, tool specs): counted in the before/after claims. */
  reservedTokens: number;
  /** The user message that started the turn in progress: it stays word for word. */
  currentTurnUserIndex?: number;
  /** The state the first message was written from, for a history whose first message does not parse (replay). */
  previous?: SummaryState;
  /** What the user typed after /compact. */
  focus?: string;
  /** Turns that were undone with /undo. */
  undone?: readonly number[];
  /** The number of the turn each message belongs to, by index; without it turns are counted as user messages. */
  turns?: readonly number[];
  /** For tests: the random source of the boundaries. */
  rand?: (n: number) => Buffer;
}

const ZERO: Usage = { promptTokens: 0, completionTokens: 0, estimated: true };
const MAX_ARGS_CHARS = 8 * 1024 * 1024;
const EXTRA_EVENTS_AFTER_OVERFLOW = 8;
/** The lines around the data in the request. */
const FRAME_TOKENS = 150;
/** After a compaction at most this much of what it was may be used (and `MAX_AFTER_WINDOW` of the window). */
const MAX_AFTER_BEFORE = 0.8;
const WRITE_TOOLS = new Set(['write_file', 'edit_file']);

/** [summary, ...pinned messages, ...history from the cut]. Throws a RangeError for a cut that would break a pair. */
export function assembleCompacted(
  history: readonly ChatMessage[],
  plan: { cut: number; pinned: readonly number[] },
  summary: ChatMessage,
): ChatMessage[] {
  const { cut, pinned } = plan;
  // the same rule isSafeCut states, spelled out here so that a bad plan fails loudly
  if (
    !Number.isInteger(cut) ||
    cut <= 0 ||
    cut >= history.length ||
    history[cut]!.role === 'tool'
  ) {
    throw new RangeError('compaction: cut is not at a safe position');
  }
  let open = 0;
  for (let k = 0; k < cut; k++) {
    const m = history[k]!;
    if (m.role === 'assistant') open += m.toolCalls?.length ?? 0;
    else if (m.role === 'tool') open--;
  }
  if (open !== 0)
    throw new RangeError('compaction: cut would separate a tool call from its result');
  let last = -1;
  for (const p of pinned) {
    if (!Number.isInteger(p) || p <= last || p >= cut || history[p]!.role !== 'user') {
      throw new RangeError('compaction: pinned messages are not user messages in front of the cut');
    }
    last = p;
  }
  return [summary, ...pinned.map((p) => history[p]!), ...history.slice(cut)];
}

/**
 * Hidden characters first, then the redaction: a secret split by a zero-width space, an escape sequence, a NUL or
 * a bidi control would otherwise slip through the redactor and be glued together again by the later cleaning.
 */
const cleanRedact = (t: string, redact: (t: string) => string): string =>
  redact(sanitizeForTerminal(t));

/**
 * Arguments arrive as JSON text, where a hidden character is often written as `\u001b` or `\u200b`: the escapes of
 * the characters the cleaning would remove are turned back into the characters first, so the cleaning sees them.
 */
const unescapeHidden = (json: string): string =>
  json.replace(/\\u([0-9a-fA-F]{4})/g, (m, hex: string) => {
    const ch = String.fromCharCode(parseInt(hex, 16));
    return sanitizeForTerminal(ch) === '' ? ch : m;
  });

function redactMessage(m: ChatMessage, redact: (t: string) => string): ChatMessage {
  const r = (t: string): string => cleanRedact(t, redact);
  switch (m.role) {
    case 'assistant':
      return {
        role: 'assistant',
        content: m.content === null ? null : r(m.content),
        ...(m.toolCalls !== undefined
          ? {
              toolCalls: m.toolCalls.map((c) => ({
                ...c,
                argsJson: r(unescapeHidden(c.argsJson)),
              })),
            }
          : {}),
      };
    case 'tool':
      return { ...m, content: r(m.content) };
    default:
      return { ...m, content: r(m.content) };
  }
}

const requestTokens = (req: ChatRequest): number =>
  req.messages.reduce((n, m) => n + estimateTokens(m.content ?? '') + 4, 0);

/**
 * A display-safe, single-line path, or undefined when nothing usable is left or when the redactor finds a secret
 * in it (the path is dropped, not kept in a damaged form). Hidden characters go before the redaction.
 */
function normalisePath(raw: unknown, redact: (t: string) => string): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  const clean = sanitizeForTerminal(raw.slice(0, 4 * MAX_SUMMARY_PATH_CHARS));
  if (clean === '' || redact(clean) !== clean) return undefined;
  const shown = escapeForDisplay(clean)
    .text.replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  const p = redact(shown).slice(0, MAX_SUMMARY_PATH_CHARS);
  if (p === '' || /[\n\r\t]/.test(p) || escapeForDisplay(p).hazards !== 0) return undefined;
  return p;
}

/**
 * The files the replaced calls changed, from the ARGUMENTS of write_file / edit_file calls whose result says ok.
 * Nothing the model wrote in its summary is read.
 */
function collectFiles(
  region: readonly { m: ChatMessage; turn: number }[],
  previous: SummaryState['files'],
  redact: (t: string) => string,
): SummaryState['files'] {
  const ok = new Set<string>();
  for (const { m } of region) {
    if (m.role === 'tool' && parseToolResult(m.content)?.status === 'ok') ok.add(m.toolCallId);
  }
  const files = new Map<string, number>();
  const put = (path: string, turn: number): void => {
    files.delete(path);
    files.set(path, turn);
  };
  // a registered secret may be newer than the summary the paths come from: a path that now matches is dropped
  for (const f of previous) if (redact(f.path) === f.path) put(f.path, f.turn);
  for (const { m, turn } of region) {
    if (m.role !== 'assistant') continue;
    for (const c of m.toolCalls ?? []) {
      if (!WRITE_TOOLS.has(c.name) || !ok.has(c.id) || c.argsJson.length > MAX_ARGS_CHARS) continue;
      let args: unknown;
      try {
        args = JSON.parse(c.argsJson);
      } catch {
        continue;
      }
      if (typeof args !== 'object' || args === null) continue;
      const p = normalisePath((args as { path?: unknown }).path, redact);
      if (p !== undefined) put(p, turn);
    }
  }
  return [...files].slice(-MAX_SUMMARY_FILES).map(([path, turn]) => ({ path, turn }));
}

interface Collected {
  text: string;
  overflow: boolean;
  done?: Extract<ChatEvent, { type: 'done' }>;
}

export async function compactHistory(o: CompactOptions): Promise<CompactOutcome> {
  const { settings: s, history } = o;
  if (o.signal.aborted) return { ok: false, code: 'aborted', usage: ZERO };
  if (!isValidHistory(history)) return { ok: false, code: 'nothing_to_compact' };
  const plan: CutPlan | undefined = planCut(history, {
    keepRecentTokens: s.keepRecentTokens,
    minReplaceTokens: s.summaryMaxTokens,
    currentTurnUserIndex: o.currentTurnUserIndex,
  });
  if (plan === undefined) return { ok: false, code: 'nothing_to_compact' };

  // ---- a result that cannot be small enough whatever the summary says costs no model call: what stays (the kept
  // tail, the pinned request, the reserved part of every request) is already over the limits
  const staying =
    o.reservedTokens +
    estimateHistoryTokens(history.slice(plan.cut)) +
    estimateHistoryTokens(plan.pinned.map((i) => history[i]!));
  const beforeAll = o.reservedTokens + estimateHistoryTokens(history);
  if (staying > MAX_AFTER_WINDOW * s.windowTokens || staying > MAX_AFTER_BEFORE * beforeAll) {
    return { ok: false, code: 'summary_ineffective', usage: { ...ZERO } };
  }

  // ---- the previous summary: the one in the history, or (replay) the one the caller kept
  const first = history[0]!;
  const parsed = parseSummaryMessage(first);
  const looksLike = isSummaryMessage(first);
  const previous: SummaryState | undefined = parsed ?? (looksLike ? o.previous : undefined);
  const skipFirst = looksLike && previous !== undefined;

  // ---- the part that goes away, with its turn numbers
  const pinned = new Set(plan.pinned);
  let turn = previous?.coversThroughTurn ?? 0;
  const region: { m: ChatMessage; turn: number }[] = [];
  for (let i = 0; i < plan.cut; i++) {
    const m = history[i]!;
    if (i === 0 && skipFirst) continue;
    if (m.role === 'user') turn++;
    const t = o.turns?.[i] ?? turn;
    if (pinned.has(i)) continue;
    region.push({ m, turn: t });
  }
  if (region.length === 0) return { ok: false, code: 'nothing_to_compact' };

  // ---- what the summariser is sent
  const redacted = region.map((r) => redactMessage(r.m, o.redact));
  const previousText = previous !== undefined ? cleanRedact(previous.text, o.redact) : undefined;
  // `summarizerInputTokens` is what the transcript and the previous summary may take; the fixed instructions
  // (SUMMARIZER_SYSTEM_PROMPT, about 600 tokens) come on top
  const overhead = FRAME_TOKENS;
  const budget =
    s.summarizerInputTokens -
    overhead -
    (previousText !== undefined ? estimateTokens(previousText) : 0);
  const transcript = shapeTranscript(redacted, {
    maxTokens: budget,
    toolResultChars: Math.max(400, Math.min(4_000, Math.floor(budget * 0.5))),
  });
  if (transcript === '') return { ok: false, code: 'nothing_to_compact' };
  const focus = o.focus !== undefined ? cleanRedact(o.focus, o.redact) : undefined;
  const req = buildSummarizerRequest({
    route: s.summarizerRoute ?? o.model,
    transcript,
    ...(focus !== undefined ? { focus } : {}),
    ...(previousText !== undefined ? { previous: previousText } : {}),
    maxTokens: s.summaryMaxTokens,
    ...(o.rand !== undefined ? { rand: o.rand } : {}),
  });

  // ---- the call
  const ac = new AbortController();
  let timedOut = false;
  let callerAborted = false;
  const onAbort = (): void => {
    callerAborted = true;
    ac.abort();
  };
  o.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, s.summarizerTimeoutMs);
  let abandon: () => void = () => {};
  const abandoned = new Promise<'abandoned'>((resolve) => {
    abandon = () => resolve('abandoned');
    if (ac.signal.aborted) resolve('abandoned');
    else ac.signal.addEventListener('abort', () => resolve('abandoned'), { once: true });
  });

  const cap = s.summaryMaxTokens * 16 + 1_024;
  const got: Collected = { text: '', overflow: false };
  let events = 0;
  let thrown = false;
  let iterator: AsyncIterator<ChatEvent> | undefined;
  try {
    iterator = o.backend.stream(req, ac.signal)[Symbol.asyncIterator]();
    let extra = 0;
    for (;;) {
      const next = await Promise.race([iterator.next(), abandoned]);
      if (next === 'abandoned') break;
      if (next.done === true) break;
      events++;
      const ev = next.value;
      if (ev.type === 'text') {
        if (got.overflow) {
          if (++extra > EXTRA_EVENTS_AFTER_OVERFLOW) break;
        } else if (got.text.length + ev.delta.length > cap) {
          got.overflow = true;
          got.text += ev.delta.slice(0, Math.max(0, cap - got.text.length));
        } else {
          got.text += ev.delta;
        }
      } else if (ev.type === 'done') {
        got.done = ev;
        break;
      } else if (got.overflow && ++extra > EXTRA_EVENTS_AFTER_OVERFLOW) {
        break;
      }
    }
  } catch {
    thrown = true;
  } finally {
    clearTimeout(timer);
    o.signal.removeEventListener('abort', onAbort);
    abandon();
    // do not wait for a stream that may never finish; and finish a generator that did complete
    const it = iterator;
    if (it !== undefined) {
      try {
        void Promise.resolve(it.return?.()).catch(() => {});
      } catch {
        /* ignore */
      }
    }
  }

  const estimatedUsage = (): Usage => ({
    promptTokens: requestTokens(req),
    completionTokens: estimateTokens(got.text),
    estimated: true,
  });
  // a count that is not a finite, non-negative number (NaN, Infinity, -1) is as good as none
  const sane = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const reported = got.done?.usage;
  const spent = (): Usage =>
    reported !== undefined && sane(reported.promptTokens) && sane(reported.completionTokens)
      ? reported
      : thrown && events === 0 && !timedOut && !callerAborted
        ? { ...ZERO }
        : estimatedUsage();

  if (timedOut) return { ok: false, code: 'summarizer_timeout', usage: spent() };
  if (callerAborted || o.signal.aborted) return { ok: false, code: 'aborted', usage: spent() };
  const done = got.done;
  if (thrown || (done !== undefined && (done.partial || done.finishReason === 'error'))) {
    return { ok: false, code: 'summarizer_failed', usage: spent() };
  }
  // an answer past the cap was cut off (and the stream abandoned): a summary that long is not accepted
  if (got.overflow)
    return { ok: false, code: 'summary_invalid', usage: spent(), rejection: 'too_long' };
  if (done === undefined) return { ok: false, code: 'summarizer_failed', usage: spent() };

  // ---- the answer
  const v = validateSummary(got.text, done.finishReason, {
    maxTokens: s.summaryMaxTokens,
    redact: o.redact,
  });
  if (!v.ok) return { ok: false, code: 'summary_invalid', usage: spent(), rejection: v.code };

  // the same number as `planCut` gives (a turn is covered when all of it is summarised: a cut inside a turn, and
  // the current turn the cut is inside of, leave that turn out), but from the caller's own turn numbers
  const turnBefore = o.turns?.[plan.cut - 1];
  const turnAfter = o.turns?.[plan.cut];
  const covers = Math.max(
    previous?.coversThroughTurn ?? 0,
    turnBefore === undefined || turnAfter === undefined
      ? plan.coversThroughTurn
      : turnAfter === turnBefore
        ? turnBefore - 1
        : turnBefore,
  );
  const state: SummaryState = {
    text: v.text,
    generation: (previous?.generation ?? 0) + 1,
    coversThroughTurn: covers,
    files: collectFiles(region, previous?.files ?? [], o.redact),
    undoneTurns: [
      ...new Set([
        ...(previous?.undoneTurns ?? []),
        ...(o.undone ?? []).filter((t) => Number.isInteger(t) && t >= 1 && t <= covers),
      ]),
    ].sort((a, b) => a - b),
  };
  let made: { message: ChatMessage; boundary: string };
  let out: ChatMessage[];
  try {
    made = makeSummaryMessage(state, o.rand);
    out = assembleCompacted(history, plan, made.message);
  } catch {
    return { ok: false, code: 'summary_invalid', usage: spent() };
  }
  // the gates of last resort: a result that is not what it should be is not returned
  if (
    !isValidHistory(out) ||
    parseSummaryMessage(out[0]!) === undefined ||
    out[out.length - 1] !== history[history.length - 1]
  ) {
    return { ok: false, code: 'summary_invalid', usage: spent() };
  }
  const beforeTokens = o.reservedTokens + estimateHistoryTokens(history);
  const afterTokens = o.reservedTokens + estimateHistoryTokens(out);
  if (
    afterTokens > MAX_AFTER_WINDOW * s.windowTokens ||
    afterTokens > MAX_AFTER_BEFORE * beforeTokens
  ) {
    return { ok: false, code: 'summary_ineffective', usage: spent() };
  }
  return {
    ok: true,
    result: {
      history: out,
      summary: state,
      replacedMessages: plan.cut - plan.pinned.length,
      beforeTokens,
      afterTokens,
      usage: spent(),
      method: 'summary',
      boundary: made.boundary,
      cut: plan.cut,
      pinned: [...plan.pinned],
    },
  };
}
