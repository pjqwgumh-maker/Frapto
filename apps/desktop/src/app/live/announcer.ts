// SPDX-License-Identifier: Apache-2.0
import { useEffect } from 'react';

/**
 * The one place the app speaks to a screen reader without being asked.
 *
 * Several parts of the screen have something to say about the same event: the connection going away, the
 * answer finishing, the conversation list changing. If each owned a polite live region, one event could be
 * read out in two or three separate updates, in whatever order the regions happened to render.
 *
 * So they only offer a sentence on a topic. One region (created here, outside the React tree and outside
 * `#root`, so an open dialog does not silence it) speaks them together, in the fixed order of TOPICS, as a
 * single update, at most once per `gapMs`. A sentence offered again on the same topic before it is spoken
 * replaces the earlier one (a burst is one update); an empty sentence withdraws it.
 *
 * Errors that need attention now keep their own alert next to the thing that failed; neither is ambient,
 * and neither repeats what is said here (liveRegions.scan.test.ts lists every live region in the source
 * and fails on a new one).
 *
 * Copied from Relay Desktop's announcer and cut down to this app's topics (plan D13: nothing is shared).
 */

/** Topics in the order they are read when several are due together. */
export const TOPICS = [
  'state', // the connection
  'work', // the coding screen's entry: which folder, opening a conversation
  'turn', // the answer: in progress, complete, cut off, stopped, result unknown
  'compose', // the request field: asking it to stop, the stop got no answer, the text could not be sent
  'approval', // a permission: asked, allowed, rejected, ran out of time, result unknown
  'mode', // how much is asked: changing, changed, refused, result unknown
  'undo', // an undo: restoring, put back, only partly, nothing, refused, result unknown
  'list', // the conversation list: created, deleted
] as const;
export type Topic = (typeof TOPICS)[number];

export interface AnnouncerOptions {
  /** How long offers are gathered before they are spoken together. 0 means the end of the current task. */
  batchMs?: number;
  /** The least time between two updates of the region. */
  gapMs?: number;
  /** After this long without a new update the region is emptied, so stale text is not left to be browsed. 0 keeps it. */
  clearMs?: number;
  now?: () => number;
  /** Starts a timer and returns its canceller. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Where the region is put. Nothing is created without a document. */
  doc?: Document | undefined;
}

/** What the app runs with. */
export const PRODUCTION_TIMING = { batchMs: 300, gapMs: 1000, clearMs: 6000 } as const;
/** For tests: speak at the end of the current task, never wait, never clear. */
export const IMMEDIATE = { batchMs: 0, gapMs: 0, clearMs: 0 } as const;

export interface Announcer {
  /** Offer `text` on `topic`. '' withdraws what was offered and not yet spoken. */
  say(topic: Topic, text: string): void;
  /** Speak what is due now (tests, and leaving the app). */
  flush(): void;
  /** The region's text as a screen reader has it. */
  spoken(): string;
  /** The live region, when there is a document. */
  readonly element: HTMLElement | undefined;
  /** Remove the region and cancel what is waiting. */
  dispose(): void;
}

const defaultTimer = (fn: () => void, ms: number): (() => void) => {
  if (ms <= 0) {
    let live = true;
    queueMicrotask(() => live && fn());
    return () => {
      live = false;
    };
  }
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

const ENDS = /[.。!?！？:：]$/;
const CJK = /[\u3040-\u30ff\u4e00-\u9fff]/;

/** Sentences of one update, each closed so the reader pauses between them. */
export function compose(sentences: string[]): string {
  return sentences.map((s) => (ENDS.test(s) ? s : s + (CJK.test(s) ? '。' : '.'))).join(' ');
}

export function createAnnouncer(o: AnnouncerOptions = {}): Announcer {
  const batchMs = o.batchMs ?? PRODUCTION_TIMING.batchMs;
  const gapMs = o.gapMs ?? PRODUCTION_TIMING.gapMs;
  const clearMs = o.clearMs ?? PRODUCTION_TIMING.clearMs;
  const now = o.now ?? (() => Date.now());
  const setTimer = o.setTimer ?? defaultTimer;
  const doc = 'doc' in o ? o.doc : typeof document === 'undefined' ? undefined : document;

  const pending = new Map<Topic, string>();
  let cancelFlush: (() => void) | undefined;
  let cancelClear: (() => void) | undefined;
  let lastAt = -Infinity;
  let shown = '';
  /** The topics whose sentences are in `shown`. When all have withdrawn, the text is stale and goes. */
  const shownTopics = new Set<Topic>();
  let count = 0;

  let element: HTMLElement | undefined;
  if (doc) {
    element = doc.createElement('div');
    element.className = 'fr-sr';
    element.setAttribute('role', 'status');
    element.setAttribute('aria-live', 'polite');
    element.setAttribute('aria-atomic', 'true');
    element.setAttribute('data-announcer', '');
    // An open dialog makes everything else in the page inert; this region is not "everything else".
    element.setAttribute('data-fr-live', '');
    element.setAttribute('data-count', '0');
    doc.body.appendChild(element);
  }

  function show(text: string) {
    shown = text;
    if (!element) return;
    // A new child each time: a region whose text is replaced by the same text is not read again.
    const span = element.ownerDocument.createElement('span');
    span.textContent = text;
    element.replaceChildren(span);
    if (text !== '') element.setAttribute('data-count', String(++count));
  }

  function flush() {
    cancelFlush?.();
    cancelFlush = undefined;
    if (pending.size === 0) return;
    const sentences: string[] = [];
    shownTopics.clear();
    for (const topic of TOPICS) {
      const s = pending.get(topic);
      if (!s) continue;
      shownTopics.add(topic);
      if (!sentences.includes(s)) sentences.push(s);
    }
    pending.clear();
    if (sentences.length === 0) return;
    lastAt = now();
    show(compose(sentences));
    cancelClear?.();
    cancelClear = undefined;
    if (clearMs > 0) {
      cancelClear = setTimer(() => {
        cancelClear = undefined;
        show('');
      }, clearMs);
    }
  }

  function schedule() {
    if (cancelFlush) return;
    const wait = Math.max(batchMs, lastAt + gapMs - now());
    cancelFlush = setTimer(() => {
      cancelFlush = undefined;
      flush();
    }, wait);
  }

  return {
    say(topic, text) {
      if (text === '') {
        pending.delete(topic);
        // What was said is no longer so: once every topic of the current update has withdrawn, the
        // region is emptied (a removal is not read out; one remaining sentence is left as it is).
        if (shownTopics.delete(topic) && shownTopics.size === 0 && shown !== '') {
          cancelClear?.();
          cancelClear = undefined;
          show('');
        }
        return;
      }
      pending.set(topic, text);
      schedule();
    },
    flush,
    spoken: () => shown,
    element,
    dispose() {
      cancelFlush?.();
      cancelClear?.();
      cancelFlush = cancelClear = undefined;
      pending.clear();
      element?.remove();
    },
  };
}

let shared: Announcer = createAnnouncer(PRODUCTION_TIMING);

/** Tests only: swap the shared announcer (and its clock). The old one's region is removed. */
export function __setAnnouncerForTest(a: Announcer): void {
  shared.dispose();
  shared = a;
}

/** The announcer the app is using. */
export function currentAnnouncer(): Announcer {
  return shared;
}

/**
 * Offer a sentence on a topic for as long as it is the current one. Nothing is rendered by the
 * caller: the text is spoken by the one region in `document.body`.
 */
export function useAnnounce(topic: Topic, text: string, again?: number): void {
  useEffect(() => {
    shared.say(topic, text);
    return () => shared.say(topic, '');
    // `again` is how a sentence that is the same as last time is said again (a second reply).
  }, [topic, text, again]);
}
