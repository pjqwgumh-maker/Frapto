// SPDX-License-Identifier: Apache-2.0
/**
 * Replay of the messages of a session file, with its `compaction` and `undo` records, in log order.
 *
 * The file is data that anyone may have edited or damaged, so a compaction record is believed only when it fits the
 * messages in front of it exactly; one that does not is ignored with a warning, and the history is then what it
 * would be without it (longer, never wrong). A record is never allowed to name a message that does not exist, to
 * pin a message that is not the request of the turn in progress, to go back to an older summary, or to carry a
 * summary that could not be written as a message.
 */
import { elisionStub } from '../context/elide.js';
import { MAX_SUMMARY_UNDONE, renderSummaryMessage, type SummaryState } from '../context/message.js';
import { validateSummary } from '../context/summarizer.js';
import type { ChatMessage, HistoryTrace, SessionRecord } from '../types.js';

type CompactionRecord = Extract<SessionRecord, { type: 'compaction' }>;

interface Item {
  message: ChatMessage;
  seq: number;
  turn: number;
  /** Its turn was undone. */
  dead: boolean;
  /** A summary stands in its place. */
  gone: boolean;
}

export interface Replayed {
  history: ChatMessage[];
  /** Parallel to `history`: the seq of each message (0: no record) and its turn. */
  trace: HistoryTrace;
  /** The summary `history` starts with, when it does. */
  summary?: SummaryState;
  /** Warnings, each one short and fixed (nothing from the file goes into them). */
  warnings: string[];
}

const MAX_KEPT = 1; // the request of the turn in progress
/**
 * The most compactions one session can have had: far more than anyone will make, far fewer than a number that would
 * leave no room for the next one (the generation of a record is one more than the one before it).
 */
export const MAX_GENERATION = 10_000;

export interface ReplayOptions {
  /** `ContextSettings.summaryMaxTokens`: what a summary may weigh, as the loop that wrote it was held to. */
  summaryMaxTokens: number;
}

export class ReplayLog {
  private readonly items: Item[] = [];
  private readonly byTurn = new Map<number, number[]>();
  private head: { state: SummaryState; boundary: string } | undefined;
  private maxTurn = 0;
  private readonly warned = new Set<string>();

  constructor(private readonly options: ReplayOptions) {}

  /** Number of message records seen so far: the seq of the last one. */
  get messageCount(): number {
    return this.items.length;
  }

  warnings(): string[] {
    return [...this.warned];
  }

  private warn(text: string): void {
    this.warned.add(text);
  }

  addMessage(message: ChatMessage, turn: number): void {
    const at =
      this.items.push({ message, seq: this.items.length + 1, turn, dead: false, gone: false }) - 1;
    if (turn > this.maxTurn) this.maxTurn = turn;
    const list = this.byTurn.get(turn);
    if (list === undefined) this.byTurn.set(turn, [at]);
    else list.push(at);
  }

  /**
   * The turn was undone: its messages go. A turn the summary already covers (wholly or in part) cannot go from the
   * history, so the summary says it was undone.
   */
  undo(turn: number): void {
    const at = this.byTurn.get(turn) ?? [];
    let summarised = false;
    for (const i of at) {
      if (this.items[i]!.gone) summarised = true;
      this.items[i]!.dead = true;
    }
    this.byTurn.delete(turn);
    const h = this.head;
    if (h === undefined || turn < 1) return;
    if (turn > h.state.coversThroughTurn && !summarised) return;
    if (h.state.undoneTurns.includes(turn)) return;
    const undone = [...h.state.undoneTurns, turn].sort((a, b) => a - b);
    while (undone.length > MAX_SUMMARY_UNDONE) undone.shift(); // the oldest are the ones least likely to matter
    this.head = { state: { ...h.state, undoneTurns: undone }, boundary: h.boundary };
  }

  /**
   * Applies a compaction record, or ignores it with a warning. Returns whether its cost is to be counted: true for
   * a record that was applied and for one that names no messages (it cost something either way), false for one
   * that does not fit the log (a forged or damaged record must not be able to change the budget).
   */
  compaction(rec: CompactionRecord): boolean {
    if (rec.method === 'elision') return this.elide(rec);
    return this.summarise(rec);
  }

  private aliveAboveCover(covers: number): Item | undefined {
    for (let i = covers; i < this.items.length; i++) {
      const it = this.items[i]!;
      if (!it.gone && !it.dead) return it;
    }
    return undefined;
  }

  private summarise(rec: CompactionRecord): boolean {
    const { summary, boundary } = rec;
    if (summary === undefined || boundary === undefined) {
      this.warn('a compaction record was ignored (it has no summary)');
      return false;
    }
    if (rec.coversThroughSeq === undefined || rec.keepSeqs === undefined) {
      // the loop that wrote it did not know where its history came from: there is nothing to replay it on
      this.warn('a compaction record did not say which messages it covers and was ignored');
      return true;
    }
    const covers = rec.coversThroughSeq;
    const bad = (why: string): false => {
      this.warn(`a compaction record was ignored (${why})`);
      return false;
    };
    // what the loop could not have written is not believed, whatever else it says (the writer and the live path
    // hold a summary to the same rules: size, sections, no refusal)
    if (rec.turn > this.maxTurn) return bad('it belongs to a turn that does not exist');
    if (covers < 1) return bad('it covers no message');
    if (summary.generation > MAX_GENERATION) return bad('its number is not believable');
    if (
      !validateSummary(summary.text, 'stop', {
        maxTokens: this.options.summaryMaxTokens,
        redact: (t) => t,
      }).ok
    ) {
      return bad(
        "its summary does not pass today's checks (it may be larger than the limit now set for summaries) or is not one the summariser could have produced",
      );
    }
    if (rec.messageCount !== this.items.length) {
      return bad('it does not match the messages that come before it in the file');
    }
    if (covers > this.items.length) return bad('it covers messages that do not exist');
    const cur = this.head?.state;
    if (cur !== undefined && summary.generation <= cur.generation) {
      return bad('it is not newer than the summary before it');
    }
    if (
      (cur !== undefined && summary.coversThroughTurn < cur.coversThroughTurn) ||
      summary.coversThroughTurn > rec.turn // (and so no more than the newest turn of the file: see above)
    ) {
      return bad('it covers turns that do not exist');
    }
    if (rec.keepSeqs.length > MAX_KEPT) return bad('it keeps too many messages');
    const keep = new Set<number>();
    const next = this.aliveAboveCover(covers);
    for (const k of rec.keepSeqs) {
      const it = this.items[k - 1];
      if (
        it === undefined ||
        it.gone ||
        it.dead ||
        it.message.role !== 'user' ||
        (k > covers && k !== next?.seq)
      ) {
        return bad('it keeps a message that is not there or not the request in progress');
      }
      keep.add(k);
    }
    try {
      renderSummaryMessage(summary, boundary);
    } catch {
      return bad('its summary cannot be written');
    }
    for (let i = 0; i < covers; i++) {
      const it = this.items[i]!;
      if (!keep.has(it.seq)) it.gone = true;
    }
    this.head = { state: summary, boundary };
    return true;
  }

  private elide(rec: CompactionRecord): boolean {
    const seqs = rec.elideSeqs ?? [];
    if (rec.turn > this.maxTurn) {
      this.warn('a compaction record was ignored (it belongs to a turn that does not exist)');
      return false;
    }
    if (rec.messageCount !== this.items.length) {
      this.warn(
        'a compaction record was ignored (it does not match the messages that come before it in the file)',
      );
      return false;
    }
    for (const s of seqs) {
      const it = this.items[s - 1];
      if (it === undefined || it.message.role !== 'tool') {
        this.warn('a compaction record was ignored (it names a message that is not a tool result)');
        return false;
      }
    }
    const names = new Map<string, string>();
    for (const it of this.items) {
      if (it.gone || it.dead || it.message.role !== 'assistant') continue;
      for (const c of it.message.toolCalls ?? []) names.set(c.id, c.name);
    }
    for (const s of seqs) {
      const it = this.items[s - 1]!;
      if (it.gone || it.dead || it.message.role !== 'tool') continue;
      const stub = elisionStub(it.message, names.get(it.message.toolCallId));
      if (stub !== undefined) it.message = stub;
    }
    return true;
  }

  /** The messages that remain, in order, with the summary first when there is one. */
  result(): {
    history: ChatMessage[];
    seqs: number[];
    turns: number[];
    summary?: SummaryState;
  } {
    const history: ChatMessage[] = [];
    const seqs: number[] = [];
    const turns: number[] = [];
    if (this.head !== undefined) {
      history.push(renderSummaryMessage(this.head.state, this.head.boundary));
      seqs.push(0);
      turns.push(this.head.state.coversThroughTurn);
    }
    for (const it of this.items) {
      if (it.dead || it.gone) continue;
      history.push(it.message);
      seqs.push(it.seq);
      turns.push(it.turn);
    }
    return {
      history,
      seqs,
      turns,
      ...(this.head !== undefined ? { summary: this.head.state } : {}),
    };
  }
}
