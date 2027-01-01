// SPDX-License-Identifier: Apache-2.0
import { createDisplay, type Redactor } from '@frapto/agent-core/browser';
import { NetworkError } from '@frapto/api-client';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { buildContext, type ContextPack, type PackScope } from './context/pack';
import { isRec, own, type AssistantData } from './context/safe';
import { mapChatFailure, mapError, outcomeUnknown, type AssistantErrorCode } from './errors';
import type { AssistantPort } from './port';
import { parseReply, type ParsedReply } from './reply/parse';
import { SYSTEM_PROMPT } from './reply/prompt';

export type { AssistantErrorCode } from './errors';

export type Turn = { role: 'user'; text: string } | { role: 'assistant'; parsed: ParsedReply };

/** One message of the request, as it is sent. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type AssistantPhase =
  | { kind: 'idle' }
  /** Reading the relay to build the context. Nothing has been sent. It can be cancelled. */
  | { kind: 'reading' }
  /**
   * Waiting for the person to read what would leave and confirm. Nothing has been sent.
   * `messages` is the whole request body's message list: the review shows it and `confirm` sends
   * it (when nothing changed), so what is shown is what leaves.
   */
  | {
      kind: 'review';
      pack: ContextPack;
      question: string;
      history: number;
      messages: readonly ChatMessage[];
    }
  /** Reading the relay again, then one chat call. It can be cancelled. `question` is the reviewed, masked one. */
  | { kind: 'waiting'; question: string }
  /** A fixed code. `outcomeUnknown`: the request may have been processed (no answer came back). */
  | { kind: 'error'; code: AssistantErrorCode; outcomeUnknown?: true };

export interface AssistantState {
  phase: AssistantPhase;
  route: string | undefined;
  turns: Turn[];
  setRoute(name: string | undefined): void;
  /** Reads the relay and builds the context. Sends nothing. */
  ask(question: string, scope?: PackScope): Promise<void>;
  /** From review only: reads again, and if nothing changed makes the one chat call. */
  confirm(): Promise<void>;
  cancel(): void;
  reset(): void;
}

export interface AssistantOptions {
  /** Null while there is no connection. */
  port: AssistantPort | null;
  /** A redactor that knows the relay token (the connection layer registers it; this code never sees it). */
  redactor(): Promise<Redactor>;
  /** A new value (token rotation, another relay) drops the whole conversation. */
  epoch: object;
  lang: 'ja' | 'en';
  /** Random bytes for the data boundaries. Tests inject a counter. */
  rand?: (n: number) => Uint8Array;
}

export const MAX_REPLY_TOKENS = 2048;
export const MAX_TURNS = 20;
export const MAX_HISTORY_TURNS = 12; // 6 round trips
export const MAX_QUESTION_CHARS = 2000;

const IDLE: AssistantPhase = { kind: 'idle' };
const DEFAULT_SCOPE: PackScope = { kind: 'overview' };

function defaultRand(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

/** Calls a random source and remembers the bytes it gave, so the same text can be built again. */
function recorder(source: (n: number) => Uint8Array, replay: Uint8Array[] = []) {
  const used: Uint8Array[] = [];
  let i = 0;
  const rand = (n: number): Uint8Array => {
    const old = replay[i++];
    const bytes = old !== undefined && old.length === n ? old.slice() : source(n);
    used.push(bytes.slice());
    return bytes;
  };
  return { rand, used };
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const c = text.charCodeAt(max - 1);
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/** What goes to the model as the person's words: control characters out, secrets masked, short. */
function cleanQuestion(q: string, redact: Redactor): string {
  return cut(createDisplay(redact).render(q), MAX_QUESTION_CHARS).trim();
}

/** A reply as text for the next request: already sanitised by the parser, code blocks fenced. */
function replyText(parsed: ParsedReply, redact: Redactor): string {
  const text = parsed.blocks
    .map((b) => (b.kind === 'text' ? b.text : '```' + b.lang + '\n' + b.text + '\n```'))
    .join('\n');
  return redact(text);
}

/** The parts of the request that are fixed when the review is made. */
interface Frozen {
  system: string;
  history: ChatMessage[];
}

/** The one place that builds the messages: the review shows them and the request carries them. */
function freeze(lang: 'ja' | 'en', turns: readonly Turn[], redact: Redactor): Frozen {
  return {
    system: SYSTEM_PROMPT(lang),
    history: turns
      .slice(-MAX_HISTORY_TURNS)
      .map((t): ChatMessage =>
        t.role === 'user'
          ? { role: 'user', content: t.text }
          : { role: 'assistant', content: replyText(t.parsed, redact) },
      ),
  };
}

function messagesOf(f: Frozen, packText: string, question: string): ChatMessage[] {
  return [
    { role: 'system', content: f.system },
    ...f.history,
    { role: 'user', content: `${packText}\n\n${question}` },
  ];
}

/** The text of the model's answer, or null when the body does not have the one shape that is read. */
function replyContent(body: unknown): string | null {
  if (!isRec(body)) return null;
  const choices = own(body, 'choices');
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const content = own(own(choices[0], 'message'), 'content');
  return typeof content === 'string' && content.trim() !== '' ? content : null;
}

interface Snapshot {
  phase: AssistantPhase;
  route: string | undefined;
  turns: Turn[];
}

interface Reviewed {
  pack: ContextPack;
  question: string;
  scope: PackScope;
  route: string;
  /** The system prompt and history as they were when the review was made. */
  frozen: Frozen;
  messages: ChatMessage[];
  /** The random bytes of the boundaries in `pack`, replayed when the context is built again. */
  bytes: Uint8Array[];
}

class AllReadsFailed extends Error {
  constructor(readonly reason: unknown) {
    super('all reads failed');
  }
}

async function gather(
  port: AssistantPort,
  scope: PackScope,
  signal: AbortSignal,
): Promise<AssistantData> {
  const o = { signal };
  const reads = await Promise.allSettled([
    port.getConfig(o),
    port.listRoutes(o),
    port.listProviders(o),
    port.listKeys(o),
    port.healthDeep(o),
    port.listLogs({ ...o, limit: 20 }),
    ...(scope.kind === 'log' ? [port.getLog(scope.id, o)] : []),
  ]);
  if (reads.every((r) => r.status === 'rejected')) {
    throw new AllReadsFailed((reads[0] as PromiseRejectedResult).reason);
  }
  const [config, routes, providers, keys, health, logs, log] = reads.map((r) =>
    r.status === 'fulfilled' ? r.value : undefined,
  ) as [
    { config?: AssistantData['config'] } | undefined,
    { routes?: AssistantData['routes'] } | undefined,
    { providers?: AssistantData['providers'] } | undefined,
    { keys?: AssistantData['keys'] } | undefined,
    AssistantData['health'] | undefined,
    { requests?: AssistantData['logs'] } | undefined,
    AssistantData['log'] | undefined,
  ];
  return {
    config: config?.config ?? null,
    routes: routes?.routes ?? [],
    providers: providers?.providers ?? [],
    keys: keys?.keys ?? [],
    health: health ?? null,
    logs: logs?.requests ?? [],
    ...(scope.kind === 'log' ? { log: log ?? null } : {}),
  };
}

/**
 * The conversation, outside React so that every step is synchronous where it must be (a second click
 * cannot start a second send) and so that a late answer can be told apart: each ask / confirm /
 * cancel / reset takes a new generation, and an answer from an older one is dropped on arrival.
 */
class Controller {
  deps!: AssistantOptions;
  private snap: Snapshot = { phase: IDLE, route: undefined, turns: [] };
  private listeners = new Set<() => void>();
  private gen = 0;
  private abort: AbortController | null = null;
  private reviewed: Reviewed | null = null;

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getSnapshot = (): Snapshot => this.snap;

  private set(patch: Partial<Snapshot>): void {
    this.snap = { ...this.snap, ...patch };
    this.listeners.forEach((l) => l());
  }

  /** Starts a new generation: everything older is cancelled and will be ignored. */
  private begin(): { mine: number; signal: AbortSignal; live(): boolean } {
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    const mine = ++this.gen;
    return { mine, signal: ac.signal, live: () => this.gen === mine };
  }

  private fail(e: unknown, sent = false): void {
    const unknown = sent && outcomeUnknown(e);
    this.reviewed = null;
    this.set({
      phase: {
        kind: 'error',
        code: mapError(e),
        ...(unknown ? { outcomeUnknown: true as const } : {}),
      },
    });
  }

  private failCode(code: AssistantErrorCode, unknown = false): void {
    this.reviewed = null;
    this.set({
      phase: { kind: 'error', code, ...(unknown ? { outcomeUnknown: true as const } : {}) },
    });
  }

  setRoute = (name: string | undefined): void => {
    const next = name === undefined || name === '' ? undefined : name;
    if (next === this.snap.route) return;
    // What was reviewed was built for another route.
    if (this.snap.phase.kind === 'review' || this.snap.phase.kind === 'reading') {
      this.begin();
      this.reviewed = null;
      this.set({ route: next, phase: IDLE });
    } else this.set({ route: next });
  };

  ask = async (question: string, scope: PackScope = DEFAULT_SCOPE): Promise<void> => {
    if (this.snap.phase.kind === 'waiting') return;
    if (typeof question !== 'string' || question.trim() === '') return;
    const route = this.snap.route;
    const g = this.begin();
    this.reviewed = null;
    if (route === undefined) {
      this.failCode('no_route');
      return;
    }
    this.set({ phase: { kind: 'reading' } });
    const port = this.deps.port;
    try {
      if (port === null) throw new AllReadsFailed(new NetworkError('no connection'));
      const redact = await this.deps.redactor();
      if (!g.live()) return;
      const q = cleanQuestion(question, redact);
      if (q === '') {
        this.set({ phase: IDLE });
        return;
      }
      const data = await gather(port, scope, g.signal);
      if (!g.live()) return;
      const rec = recorder(this.deps.rand ?? defaultRand);
      const pack = buildContext(data, scope, redact, rec.rand);
      const frozen = freeze(this.deps.lang, this.snap.turns, redact);
      const messages = messagesOf(frozen, pack.text, q);
      this.reviewed = { pack, question: q, scope, route, frozen, messages, bytes: rec.used };
      this.set({
        phase: { kind: 'review', pack, question: q, history: frozen.history.length, messages },
      });
    } catch (e) {
      if (!g.live()) return;
      this.fail(e instanceof AllReadsFailed ? e.reason : e);
    }
  };

  confirm = async (): Promise<void> => {
    const rv = this.reviewed;
    if (this.snap.phase.kind !== 'review' || rv === null) return;
    const g = this.begin();
    this.set({ phase: { kind: 'waiting', question: rv.question } });
    const port = this.deps.port;
    let sent = false;
    try {
      if (port === null) throw new AllReadsFailed(new NetworkError('no connection'));
      const redact = await this.deps.redactor();
      if (!g.live()) return;
      // Read again: what leaves must be what the person was shown a moment ago.
      const data = await gather(port, rv.scope, g.signal);
      if (!g.live()) return;
      const rec = recorder(this.deps.rand ?? defaultRand, rv.bytes);
      const pack = buildContext(data, rv.scope, redact, rec.rand);
      if (pack.text !== rv.pack.text) {
        // Same system prompt and history as shown before; only the context moved.
        const messages = messagesOf(rv.frozen, pack.text, rv.question);
        this.reviewed = { ...rv, pack, messages, bytes: rec.used };
        this.set({
          phase: {
            kind: 'review',
            pack,
            question: rv.question,
            history: rv.frozen.history.length,
            messages,
          },
        });
        return;
      }
      // Exactly the messages the review showed.
      const request = {
        model: rv.route,
        messages: rv.messages,
        max_tokens: MAX_REPLY_TOKENS,
        stream: false,
      };
      sent = true;
      const res = await port.chat(request, { signal: g.signal });
      if (!g.live()) return;
      const bad = mapChatFailure(res.status);
      if (bad !== undefined) {
        this.failCode(bad, res.status === 504);
        return;
      }
      const content = replyContent(res.body);
      const parsed = content === null ? null : parseReply(content, redact);
      if (parsed === null || parsed.blocks.length === 0) {
        this.failCode('bad_reply');
        return;
      }
      this.reviewed = null;
      this.set({
        phase: IDLE,
        turns: [
          ...this.snap.turns,
          { role: 'user', text: rv.question } as Turn,
          { role: 'assistant', parsed } as Turn,
        ].slice(-MAX_TURNS),
      });
    } catch (e) {
      if (!g.live()) return;
      this.fail(e instanceof AllReadsFailed ? e.reason : e, sent);
    }
  };

  cancel = (): void => {
    this.begin();
    this.reviewed = null;
    if (this.snap.phase.kind !== 'idle') this.set({ phase: IDLE });
  };

  reset = (): void => {
    this.begin();
    this.reviewed = null;
    this.set({ phase: IDLE, turns: [] });
  };

  /** Unmount: stop what is in flight; whatever arrives later belongs to an older generation. */
  dispose = (): void => {
    this.begin();
    this.reviewed = null;
  };
}

/**
 * The assistant's state machine: idle -> (ask: reads only) review -> (confirm) waiting -> idle | error.
 * Nothing is sent before `confirm`, `confirm` only works from review, and the whole conversation lives
 * in this hook's memory: not in storage, not in a cache, not in a URL.
 */
export function useAssistant(opts: AssistantOptions): AssistantState {
  const ref = useRef<Controller | null>(null);
  ref.current ??= new Controller();
  const ctl = ref.current;
  ctl.deps = opts;
  const snap = useSyncExternalStore(ctl.subscribe, ctl.getSnapshot, ctl.getSnapshot);

  const epoch = useRef(opts.epoch);
  useEffect(() => {
    if (epoch.current !== opts.epoch) {
      epoch.current = opts.epoch;
      ctl.reset();
    }
  }, [opts.epoch, ctl]);
  useEffect(() => () => ctl.dispose(), [ctl]);

  return useMemo<AssistantState>(
    () => ({
      phase: snap.phase,
      route: snap.route,
      turns: snap.turns,
      setRoute: ctl.setRoute,
      ask: ctl.ask,
      confirm: ctl.confirm,
      cancel: ctl.cancel,
      reset: ctl.reset,
    }),
    [snap, ctl],
  );
}
