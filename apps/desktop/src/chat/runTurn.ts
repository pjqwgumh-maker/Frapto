// SPDX-License-Identifier: Apache-2.0
//
// Drives one streaming chat call and reports it as reducer actions. It keeps no state of its own: what the
// screen shows is whatever `turnReducer` makes of the actions. What it adds is the safety around the stream:
//
//  - every piece of model text goes through the display stream (control characters, ANSI, bidi overrides
//    removed; the relay token and other secrets masked, even when split across two chunks) before anything
//    else sees it, including the text a broken stream carries inside its error;
//  - the answer is cut at MAX_ANSWER_BYTES and the stream is no longer read after that (D11);
//  - an error is reduced to the few fields the reducer reads (it never passes on a message: peer text, and
//    such a message can quote the request), and nothing is ever retried (D9): a 504, 502 or 408, a dropped connection or
//    a stalled stream is an unknown outcome, because the relay or the provider may have done and billed
//    the work;
//  - stopping only ends the wait on this side. The relay and the provider may go on (D9).
// Nothing here logs. Text is handed over in batches (`scheduleFlush`), with no timers of its own: the clock
// and the scheduler are injected, so tests need neither real time nor animation frames.

import {
  createDisplayStream,
  createRedactor,
  type DisplayStream,
} from '@frapto/agent-core/browser';
import {
  createRelayBackend,
  type ChatBackend,
  type ChatEvent,
  type ChatRequest,
  type RelayConnection,
} from '@frapto/relay-client/browser';
import { isAbortError } from './errors';
import { ownValue } from './safeRead';
import { parseStamp } from './stamp';
import { cutToBytes, MAX_RESPONSE_BYTES, utf8Length, type TurnAction } from './turn';

/** D11: one answer is at most 256 KiB (UTF-8). The same number as the reducer's own limit. */
export const MAX_ANSWER_BYTES: 262144 = MAX_RESPONSE_BYTES as 262144;

/** Text is handed to the reducer at once only when at least this long has passed since the last hand-over. */
export const FLUSH_GAP_MS = 40;

export interface RunTurnDeps {
  backend: ChatBackend;
  /** A fresh display stream for this turn (it holds state, so one per turn). */
  display: () => DisplayStream;
  now: () => number;
  /** Calls `f` soon (an animation frame in the app). Returns a function that cancels the call. */
  scheduleFlush: (f: () => void) => () => void;
}

/** What the reducer reads from an error, and nothing else. `partialText` is already sanitised. */
function scrubbed(e: unknown, render: (s: string) => string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['name', 'status', 'type', 'outcomeUnknown', 'reason'] as const) {
    const v = ownValue(e, key);
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[key] = v;
  }
  const partial = ownValue(e, 'partialText');
  if (ownValue(e, 'name') === 'StreamInterrupted' && typeof partial === 'string') {
    out.partialText = render(partial);
  }
  return out;
}

export async function runTurn(
  req: ChatRequest,
  signal: AbortSignal,
  deps: RunTurnDeps,
  emit: (a: TurnAction) => void,
): Promise<void> {
  if (signal.aborted) {
    emit({ type: 'stop' });
    return;
  }

  // The call's own abort: the caller's stop, or the answer reaching its size limit.
  const inner = new AbortController();
  let onStop: (() => void) | undefined;
  const stopped = new Promise<'stopped'>((resolve) => {
    onStop = () => {
      inner.abort();
      resolve('stopped');
    };
    signal.addEventListener('abort', onStop, { once: true });
  });
  const display = deps.display();
  let pending = ''; // display-safe text not yet handed to the reducer
  let sentBytes = 0; // bytes of text handed over or waiting in `pending`
  let capped = false;
  let lastFlush = Number.NEGATIVE_INFINITY;
  let cancelScheduled: (() => void) | undefined;

  const flush = (): void => {
    cancelScheduled = undefined;
    if (pending === '') return;
    const chunk = pending;
    pending = '';
    lastFlush = deps.now();
    emit({ type: 'text', chunk });
  };
  const flushNow = (): void => {
    cancelScheduled?.();
    flush();
  };
  /** Takes display-safe text: cut at the size limit, and handed over at once or in the next batch. */
  const accept = (safe: string): void => {
    if (safe === '' || capped) return;
    const room = MAX_ANSWER_BYTES - sentBytes;
    let add = safe;
    if (utf8Length(safe) > room) {
      add = cutToBytes(safe, room);
      capped = true;
    }
    pending += add;
    sentBytes += utf8Length(add);
    if (capped) return;
    if (deps.now() - lastFlush >= FLUSH_GAP_MS) flushNow();
    else cancelScheduled ??= deps.scheduleFlush(flush);
  };

  const iterator = (() => {
    try {
      return deps.backend.stream(req, inner.signal)[Symbol.asyncIterator]();
    } catch (e) {
      return e;
    }
  })();

  try {
    if (!isIterator(iterator)) throw iterator;
    let finished = false;
    for (;;) {
      const step = await Promise.race([iterator.next(), stopped]);
      if (step === 'stopped') break;
      if (step.done) break;
      const ev: ChatEvent = step.value;
      if (ev.type === 'meta') {
        emit({ type: 'meta', stamp: parseStamp(ev.meta) });
      } else if (ev.type === 'text') {
        accept(display.push(ev.delta));
        if (capped) break;
      } else {
        accept(display.flush());
        // The text the display stream was still holding can be what crosses the limit: that is a cut answer
        // ('cap', below), not a finished one, and `done` after `cap` would be ignored by the reducer.
        if (capped) break;
        flushNow();
        emit({ type: 'done', finishReason: ev.finishReason, partial: ev.partial });
        finished = true;
        break;
      }
    }
    if (capped) {
      flushNow();
      emit({ type: 'cap' });
    } else if (signal.aborted) {
      accept(display.flush());
      flushNow();
      emit({ type: 'stop' });
    } else if (!finished) {
      // The stream ended without saying it was done: that is a broken stream, not an answer.
      accept(display.flush());
      flushNow();
      emit({ type: 'error', error: { name: 'StreamInterrupted', reason: 'dropped' } });
    }
  } catch (e) {
    accept(display.flush());
    flushNow();
    if (signal.aborted || isAbortError(e)) emit({ type: 'stop' });
    else emit({ type: 'error', error: scrubbed(e, (s) => renderWhole(deps, s)) });
  } finally {
    cancelScheduled?.();
    if (onStop) signal.removeEventListener('abort', onStop);
    inner.abort(); // ends the call if it is still open (cap, stop); harmless after a normal end
    if (isIterator(iterator)) {
      // Stopping waits for nothing: the call is cut on this side and closed when it lets go.
      void Promise.resolve(iterator.return?.()).catch(() => {});
    }
  }
}

function isIterator(x: unknown): x is AsyncIterator<ChatEvent> {
  return (
    typeof x === 'object' && x !== null && typeof (x as { next?: unknown }).next === 'function'
  );
}

/** Text that did not arrive as events (carried by an error) takes the same way through a display stream. */
function renderWhole(deps: RunTurnDeps, text: string): string {
  const d = deps.display();
  return d.push(text) + d.flush();
}

/**
 * The app's deps: the real backend over an injected `fetch`, a display stream that masks the token.
 *
 * There is no `refresh` option on purpose (review I3). The relay token changes at every relay start, and
 * relay-client could re-discover it after a 401 and send the POST again; the desktop chat path does not:
 * a chat POST is never sent twice behind the person's back. A 401 is the explicit `auth` outcome (status
 * 'failed', errorCode 'auth': the relay answers it before doing any work, so the outcome is known), and
 * the screen offers to reconnect, which re-reads the token through the connection layer. Pinned by
 * runTurnDeps.test.ts.
 */
export function createRunTurnDeps(opts: {
  baseUrl: string;
  token: RelayConnection['token'];
  fetch: typeof fetch;
}): RunTurnDeps {
  const backend = createRelayBackend(
    { baseUrl: opts.baseUrl, token: opts.token },
    { fetch: opts.fetch, userAgent: 'frapto-desktop' },
  );
  const redact = createRedactor([opts.token]);
  return {
    backend,
    display: () => createDisplayStream(redact),
    now: () => Date.now(),
    scheduleFlush: nextFrame,
  };
}

/** An animation frame, or 50 ms if the page is hidden and frames are paused, whichever comes first. */
function nextFrame(f: () => void): () => void {
  let done = false;
  const run = (): void => {
    if (done) return;
    done = true;
    cancel();
    f();
  };
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : undefined;
  const timer = setTimeout(run, 50);
  const cancel = (): void => {
    done = true;
    if (raf !== undefined) cancelAnimationFrame(raf);
    clearTimeout(timer);
  };
  return cancel;
}
