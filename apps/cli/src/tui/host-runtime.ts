// SPDX-License-Identifier: Apache-2.0
//
// `TuiHost` over a real `Runtime`: runs turns, undoes, and replaces the runtime for /new and /resume.
//
//  - the approver the loop holds is a bridge: it forwards to whoever the App attached, and says "no" when nobody is
//    attached (so a request can never be answered by default)
//  - /undo also takes the undone turn out of the in-memory history, so the model is not told about work that was
//    taken back (a resumed session does the same from the undo record in the session file)
//  - a new runtime is composed BEFORE the old one is closed: a failure leaves the session as it was
import {
  listSessions,
  meterOf,
  runCompaction,
  runTurn,
  type AgentEvent,
  type ApprovalDecision,
  type Approver,
  type ManualResult,
} from '@frapto/agent-core';
import type { Runtime } from '../compose.ts';
import type { Translator } from '../messages/index.ts';
import { runUndo, type UndoOutcome } from '../undo.ts';
import type { TrustOffers } from './trust-offers.ts';
import type {
  ApprovalHandler,
  ApprovalRequest,
  HostStatus,
  SessionListing,
  TuiHost,
  UndoPrompts,
} from './host.ts';

export interface ApproverBridge {
  approver: Approver;
  attach(handler: ApprovalHandler | undefined): void;
}

export function createApproverBridge(): ApproverBridge {
  let handler: ApprovalHandler | undefined;
  return {
    approver: {
      request(req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision> {
        const h = handler;
        if (h === undefined || signal.aborted) return Promise.resolve('reject');
        try {
          return h(req, signal).catch((): ApprovalDecision => 'reject');
        } catch {
          return Promise.resolve('reject'); // a handler that throws at once is a no, not an exception for the loop
        }
      },
    },
    attach(h) {
      handler = h;
    },
  };
}

export interface HostOptions {
  rt: Runtime;
  version: string;
  /** The directory shown in the welcome line. */
  cwd: string;
  t: Translator;
  bridge: ApproverBridge;
  /** What compose asked about trust (for /trust). */
  offers: TrustOffers;
  /**
   * Composes a replacement runtime: `resume` is a session id, or absent for a new session. `mcpAfter`, when given, is to
   * be passed to compose (`ComposeOptions.mcpAfter`): the new runtime starts its MCP servers only after the old
   * runtime's servers have stopped, so the old and the new never run side by side.
   */
  recompose(o: {
    resume?: string;
    approval: string;
    route: string;
    mcpAfter?: Promise<void>;
  }): Promise<Runtime>;
  resumed?: { messages: number };
}

export function createHost(o: HostOptions): TuiHost {
  let rt = o.rt;
  let disposed = false;

  // ---- what the screen is told about the MCP servers (state changes, and warnings that come after the start)
  const subs = new Set<(e: { warning?: string }) => void>();
  const tell = (e: { warning?: string }): void => {
    for (const cb of [...subs]) {
      try {
        cb(e);
      } catch {
        // a listener that fails must not stop the others, nor the runtime
      }
    }
  };
  let unwatch: () => void = () => undefined;
  /** Follows `r` (and lets go of the runtime before it). Returns the warnings it already had, which are shown by the caller. */
  function watch(r: Runtime): string[] {
    unwatch();
    let live = true;
    const shown = r.warnings.slice();
    let seen = shown.length;
    // compose appends a late line to `warnings` before it tells its listeners: what is new there is what is said
    const late = (): void => {
      while (live && seen < r.warnings.length) {
        tell({ warning: r.display.render(String(r.warnings[seen++])) });
      }
    };
    const offs = [
      r.mcp?.onStatus(() => {
        if (live) tell({});
      }),
      r.onMcpWarning(late),
    ];
    void r.mcpReady.then(
      () => {
        late();
        if (live) tell({});
      },
      () => undefined,
    );
    unwatch = () => {
      live = false;
      for (const off of offs) off?.();
    };
    return shown;
  }

  const host: TuiHost = {
    version: o.version,
    cwd: o.cwd,
    t: o.t,
    get display() {
      return rt.display;
    },
    initial: {
      mode: rt.engine.getMode(),
      route: rt.deps.model,
      warnings: rt.warnings.slice(),
      ...(rt.session !== undefined ? { sessionId: rt.session.id } : {}),
      ...(o.resumed !== undefined ? { resumed: o.resumed } : {}),
    },
    async run(prompt: string, signal: AbortSignal, emit: (e: AgentEvent) => void): Promise<void> {
      const current = rt;
      try {
        await runTurn(current.deps, current.state, prompt, signal, (e) => {
          emit(e);
        });
      } catch {
        // runTurn does not throw for ordinary failures; a bug in it must not take the screen down
      }
    },
    async compact(
      focus: string | undefined,
      signal: AbortSignal,
      emit: (e: AgentEvent) => void,
    ): Promise<ManualResult> {
      const current = rt;
      try {
        return await runCompaction(current.deps, current.state, {
          signal,
          emit,
          ...(focus !== undefined ? { focus } : {}),
        });
      } catch {
        // runCompaction reports failures as events and results; a bug in it must not take the screen down
        return { status: 'failed', code: 'summarizer_failed' };
      }
    },
    async undo(prompts: UndoPrompts): Promise<UndoOutcome> {
      const out = await runUndo(
        rt,
        {
          confirm: (req) => prompts.confirm({ path: req.path, flags: req.flags }),
          restoreOutside: (req) => prompts.restoreOutside({ path: req.path, flags: req.flags }),
        },
        o.t,
      );
      // the history was rebuilt from the session file by `runUndo`: a position in it means nothing after a compaction
      return out;
    },
    setMode(mode) {
      rt.setApproval(mode);
    },
    setRoute(route) {
      rt.setRoute(route);
    },
    async newSession() {
      return swap(undefined);
    },
    async listSessions(): Promise<SessionListing[]> {
      const list = await listSessions({ dataDir: rt.dirs.data, root: rt.workspace.root });
      const own = rt.session?.id;
      return list
        .filter((s) => s.id !== own)
        .map((s) => ({
          id: s.id,
          createdAt: s.createdAt,
          preview: rt.display.render(s.preview),
        }));
    },
    async resume(id: string) {
      const r = await swap(id);
      return { ...r, messages: rt.state.history.length };
    },
    status(): HostStatus {
      return {
        ...(rt.session !== undefined ? { sessionId: rt.session.id } : {}),
        undo: rt.checkpointer.enabled,
        project: rt.project,
        userRules: rt.userRuleCount,
        tainted: rt.state.tainted,
        sandbox: rt.sandbox,
        mcp: rt.mcp?.status() ?? [],
        context: {
          estimatedTokens: Math.round(
            meterOf(rt.state).estimateNext(rt.state.history, rt.reservedTokens),
          ),
          windowTokens: rt.config.context.windowTokens,
          windowSet: rt.config.context.windowSet,
          generation: rt.state.summary?.generation ?? 0,
          autoCompact: rt.config.context.autoCompact,
        },
      };
    },
    trustOffers: () => o.offers.list(),
    async trust() {
      const list = o.offers.list();
      if (list.length === 0) return { warnings: [], granted: 0 };
      // record first: a crash after this leaves the project trusted, which is what the person said
      for (const offer of list) await rt.trustStore.trust(offer.key, offer.sha256);
      o.offers.clear();
      const approval = rt.engine.getMode();
      const route = rt.deps.model;
      const id = rt.session?.id;
      // the session's lock is held by the running runtime: let it go before the same session is opened again
      rt.dispose();
      // its servers are gone before the new runtime's are started (both use the same private directories)
      await rt.mcp?.stop().catch(() => undefined);
      let next: Runtime;
      try {
        next = await o.recompose({ ...(id !== undefined ? { resume: id } : {}), approval, route });
      } catch {
        // the session could not be opened again: carry on in a new one rather than with a closed one
        next = await o.recompose({ approval, route });
      }
      rt = next;
      const shown = watch(next);
      return {
        ...(next.session !== undefined ? { sessionId: next.session.id } : {}),
        warnings: shown,
        granted: list.length,
      };
    },
    onMcp(cb) {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
    attachApprover(h) {
      o.bridge.attach(h);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unwatch();
      subs.clear();
      o.bridge.attach(undefined);
      rt.dispose();
    },
  };

  async function swap(resume: string | undefined) {
    // the new runtime waits for the old one's MCP servers to be gone (see `mcpAfter`)
    let release: () => void = () => undefined;
    const oldStopped = new Promise<void>((r) => {
      release = r;
    });
    let next: Runtime;
    try {
      next = await o.recompose({
        ...(resume !== undefined ? { resume } : {}),
        approval: rt.engine.getMode(),
        route: rt.deps.model,
        mcpAfter: oldStopped,
      });
    } catch (e) {
      release();
      throw e;
    }
    const old = rt;
    rt = next;
    const shown = watch(next);
    try {
      old.dispose();
      await old.mcp?.stop().catch(() => undefined);
    } finally {
      release();
    }
    return {
      ...(next.session !== undefined ? { sessionId: next.session.id } : {}),
      warnings: shown,
    };
  }

  watch(rt);
  return host;
}
