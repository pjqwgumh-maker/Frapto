// SPDX-License-Identifier: Apache-2.0
//
// Is what the fake writes the protocol? Every frame the fake sends, except the ones a script marks as wrong on purpose,
// goes through this check, with the SAME schemas the real server and the real client use (the protocol package): a
// notification's params, a request's and an answer's shape, the error table, and the rules of order that the schemas cannot
// say (`seq` counts up by one per session, a turn is opened once and ended once, a call is proposed before it is completed,
// an approval is asked about a call that exists). A fault is a short line of words and places, never a value.
import {
  MAX_PENDING_SERVER_REQUESTS,
  METHODS,
  NOTIFICATIONS,
  RPC_ERROR_MESSAGES,
  SERVER_REQUESTS,
  validate,
  type RpcId,
  type Schema,
} from '@frapto/app-server-protocol';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Notifications that carry no turn of their own and that may come at any time. */
const OUT_OF_TURN = new Set([
  'approval.cancelled',
  'mcp.status',
  'session.warning',
  'session.closed',
]);

interface TurnState {
  /** The number of the turn that is open (0: none is). */
  open: number;
  last: number;
  proposed: Set<string>;
  /** Proposed and not completed. */
  live: Set<string>;
}

/** Names the protocol reserves and a v1 server never sends. */
export const RESERVED_NOTIFICATIONS: ReadonlySet<string> = new Set(['tool.output.delta']);

export class Conformance {
  readonly faults: string[] = [];
  readonly #requests = new Map<RpcId, string>();
  readonly #sessions = new Set<string>();
  readonly #closed = new Set<string>();
  readonly #seq = new Map<string, number>();
  readonly #turns = new Map<string, TurnState>();
  readonly #approvals = new Set<string>();
  readonly #pending = new Set<string>();
  readonly #asked = new Set<string>();

  #fault(where: string, what: string): void {
    this.faults.push(`${where}: ${what}`);
  }

  /** A session the fake handed out (so that a notification may name it). */
  openSession(id: string): void {
    this.#sessions.add(id);
    this.#closed.delete(id);
  }

  /** A request of the client that the fake will answer with `method`'s result. */
  expectAnswer(id: RpcId, method: string): void {
    this.#requests.set(id, method);
  }

  /** The approval asked for `approvalId` ended (an answer, a cancel). */
  approvalEnded(approvalId: string): void {
    this.#pending.delete(approvalId);
  }

  #turn(sessionId: string): TurnState {
    let t = this.#turns.get(sessionId);
    if (t === undefined) {
      t = { open: 0, last: 0, proposed: new Set(), live: new Set() };
      this.#turns.set(sessionId, t);
    }
    return t;
  }

  /**
   * A frame that is wrong on purpose: no verdict, but the counters follow it (the next frame is judged by what the client
   * has really seen, a gap or not).
   */
  observeDeliberate(msg: unknown): void {
    if (!isObj(msg) || !isObj(msg['params'])) return;
    const p = msg['params'];
    if (
      typeof msg['method'] === 'string' &&
      typeof p['sessionId'] === 'string' &&
      typeof p['seq'] === 'number'
    )
      if (msg['method'] !== 'mcp.status') this.#seq.set(p['sessionId'], p['seq']);
  }

  check(msg: unknown): void {
    if (!isObj(msg)) return this.#fault('frame', 'not an object');
    if (msg['jsonrpc'] !== '2.0') this.#fault('frame', 'jsonrpc is not "2.0"');
    const hasMethod = typeof msg['method'] === 'string';
    const hasId = Object.hasOwn(msg, 'id');
    if (hasMethod && hasId) return this.#request(msg);
    if (hasMethod) return this.#notification(msg);
    if (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) return this.#response(msg);
    this.#fault('frame', 'neither a request, a notification nor an answer');
  }

  #validate(where: string, schema: Schema, value: unknown): void {
    const v = validate(schema, value);
    if (!v.ok)
      this.#fault(
        where,
        `does not fit its schema at ${v.issues.map((i) => i.path || '/').join(', ')}`,
      );
  }

  // ---------- answers ----------

  #response(msg: Obj): void {
    const id = msg['id'] as RpcId | null;
    if (Object.hasOwn(msg, 'error')) {
      const e = msg['error'];
      if (!isObj(e) || typeof e['code'] !== 'number') return this.#fault('error answer', 'no code');
      // the words of an error are the real peer's own fixed sentence of the table; this file never reads them
      if (RPC_ERROR_MESSAGES[e['code']] === undefined)
        this.#fault('error answer', 'a code that is not in the table');
      if (id !== null) this.#requests.delete(id);
      return;
    }
    if (id === null) return this.#fault('answer', 'a result with a null id');
    const method = this.#requests.get(id);
    if (method === undefined) return this.#fault('answer', 'to a request the client did not make');
    this.#requests.delete(id);
    const def = (METHODS as Record<string, { result: Schema }>)[method];
    if (def === undefined) return this.#fault('answer', 'to a method that is not in the table');
    this.#validate(`answer to ${method}`, def.result, msg['result']);
  }

  // ---------- requests of the server ----------

  #request(msg: Obj): void {
    const method = msg['method'] as string;
    const def = (SERVER_REQUESTS as Record<string, { params: Schema }>)[method];
    if (def === undefined)
      return this.#fault('request', `${method.slice(0, 40)} is not a request of the server`);
    this.#validate(`request ${method}`, def.params, msg['params']);
    const p = msg['params'];
    if (!isObj(p)) return;
    const sid = p['sessionId'];
    const approvalId = p['approvalId'];
    const toolCallId = p['toolCallId'];
    if (typeof sid !== 'string' || typeof approvalId !== 'string' || typeof toolCallId !== 'string')
      return;
    if (!this.#sessions.has(sid))
      this.#fault('approval.request', 'names a session that was not handed out');
    if (this.#asked.has(approvalId)) this.#fault('approval.request', 'an approvalId used twice');
    this.#asked.add(approvalId);
    this.#pending.add(approvalId);
    if (this.#pending.size > MAX_PENDING_SERVER_REQUESTS)
      this.#fault('approval.request', 'more approvals wait at once than the protocol allows');
    if (!this.#turn(sid).live.has(toolCallId))
      this.#fault(
        'approval.request',
        'about a tool call that is not open (never proposed, or done)',
      );
  }

  // ---------- notifications ----------

  #notification(msg: Obj): void {
    const method = msg['method'] as string;
    const def = (NOTIFICATIONS as Record<string, { params: Schema }>)[method];
    const p = msg['params'];
    if (def === undefined) {
      // A name the protocol reserves and v1 never sends is not "a future name": a script that sends it is flagged, so no test
      // can depend on it by accident (a test that does it on purpose checks for this verdict and clears it).
      if (RESERVED_NOTIFICATIONS.has(method))
        this.#fault(`notification ${method}`, 'is reserved and is never sent in v1');
      // an unknown name is legal (the client ignores it): only its place is checked
      if (isObj(p) && typeof p['sessionId'] === 'string' && typeof p['seq'] === 'number')
        this.#order(method, p, true);
      return;
    }
    this.#validate(`notification ${method}`, def.params, p);
    if (!isObj(p) || typeof p['sessionId'] !== 'string' || typeof p['seq'] !== 'number') return;
    this.#order(method, p, false);
  }

  #order(method: string, p: Obj, unknownName: boolean): void {
    const sid = p['sessionId'] as string;
    const seq = p['seq'] as number;
    if (!this.#sessions.has(sid))
      return this.#fault(`notification ${method}`, 'names a session that was not handed out');
    if (this.#closed.has(sid)) this.#fault(`notification ${method}`, 'after session.closed');
    const last = this.#seq.get(sid) ?? 0;
    if (method === 'mcp.status') {
      if (seq !== Math.max(last, 1))
        this.#fault(`notification ${method}`, 'seq is not the last one used');
      return;
    }
    if (seq !== last + 1)
      this.#fault(
        `notification ${method}`,
        `seq is not the next one (expected ${last + 1}, got ${seq})`,
      );
    this.#seq.set(sid, seq);
    if (method === 'session.closed') this.#closed.add(sid);
    if (unknownName || OUT_OF_TURN.has(method)) return;

    const t = this.#turn(sid);
    const turn = p['turn'];
    if (typeof turn !== 'number') return;
    if (method === 'turn.started') {
      if (t.open !== 0) this.#fault(method, 'a turn is already open');
      if (turn !== t.last + 1) this.#fault(method, 'the turn number is not the next one');
      t.open = turn;
      t.last = turn;
      t.proposed = new Set();
      t.live = new Set();
      return;
    }
    if (t.open === 0) return this.#fault(`notification ${method}`, 'outside a turn (none is open)');
    if (turn !== t.open)
      this.#fault(`notification ${method}`, 'names another turn than the open one');
    const call = p['toolCallId'];
    if (method === 'tool.proposed' && typeof call === 'string') {
      if (t.proposed.has(call)) this.#fault(method, 'a tool call proposed twice in one turn');
      t.proposed.add(call);
      t.live.add(call);
    } else if (method === 'tool.completed' && typeof call === 'string') {
      if (!t.proposed.has(call)) this.#fault(method, 'for a call that was never proposed');
      else if (!t.live.has(call)) this.#fault(method, 'for a call that is already completed');
      t.live.delete(call);
    } else if (method === 'approval.resolved') {
      if (typeof call === 'string' && !t.proposed.has(call))
        this.#fault(method, 'for a call that was never proposed');
      const id = p['approvalId'];
      if (typeof id === 'string' && !this.#asked.has(id))
        this.#fault(method, 'for an approval that was never asked');
    } else if (method === 'turn.completed') {
      if (t.live.size > 0) this.#fault(method, 'a tool call is still open when the turn ends');
      t.open = 0;
    }
  }
}
