// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import type { BrowserContext, Page } from '@playwright/test';
import { MemoryStore } from '../../src/store/memoryStore';
import { StoreError, type Conversation, type Entry } from '../../src/store/types';
import type { Rig } from './relay';

/**
 * A stand-in for the Tauri shell, for the WebView page only. It is NOT the shell and proves nothing about
 * it (the shell has never been run in this environment). It stands where `window.__TAURI_INTERNALS__` does:
 * the page's `invoke` goes to this Node code, which answers the way Rust is documented to
 * (src/app/connection/tauriSource.ts, src/store/tauriStore.ts):
 *   - `relay_connection` / `relay_start`: the real relay's relay.json, read afresh on every call, and an
 *     unauthenticated health probe (a killed relay leaves its relay.json behind), as
 *     `{ base_url, token, mode: 'attached' }`; `not_found` while `relayMissing` is set or the probe fails;
 *     `relay_start` does NOT start anything (it only attaches to the relay the test runs);
 *   - `store_*`: the same MemoryStore the contract vectors run against, with every call and reply recorded,
 *     so a test can read what would have been written to desktop.db;
 *   - `appserver_start` / `appserver_write` / `appserver_stop`: a scripted child (`shell.appServer`). Lines the
 *     page writes are recorded and handed to `appServer.onLine`; what the script `emit`s goes to the page's Channel
 *     as `{kind:'line'|'invalid'|'stderr'|'close', ...}` in order, as the Rust side is documented to. The write
 *     check is a SMALL copy of the Rust guard (one line, size, JSON, no trust.grant/session.compact): the real one
 *     is cargo-tested, this only keeps a test honest about what the page may send. It never sees a token;
 *   - `node_check`, `workspace_*`: in-memory answers (`shell.nodeOk`, `shell.nextPick`, `shell.workspaces`);
 *   - anything else: rejected with `io`, and remembered in `unknownCommands`.
 */
export interface Shell {
  /** Every command the page invoked, in order, with its arguments and what came back. */
  calls: { cmd: string; args: unknown; reply?: unknown; error?: string }[];
  unknownCommands: string[];
  /** `store_status` answers this. */
  storeAvailable: boolean;
  /** `relay_connection` / `relay_start` reject with `not_found` while this is true. */
  relayMissing: boolean;
  /** When set, the relay commands hand this out as the token (a stale one: what a left-over environment variable would be). */
  tokenOverride: string | undefined;
  /** While set, `relay_connection` / `relay_start` wait for it before they answer (a slow discovery, a slow start). */
  hold: Promise<void> | undefined;
  /** The store behind the stand-in, for a test that needs a row the app did not write (an old one, or another version's). */
  store: MemoryStore;
  /** The next call of each listed command is refused with this store code (`io`, `invalid` ...), once. */
  failNext: Map<string, string>;
  /** The next call of each listed command waits for its promise before it is answered (once): a slow store. */
  holdNext: Map<string, Promise<void>>;
  /** The conversations (with their entries) the store holds now: what a later start of the app would find. */
  held(): Promise<{ c: Conversation; entries: Entry[] }[]>;
  /** The scripted app-server child behind `appserver_*`. */
  appServer: AppServerStandIn;
  /** `node_check` answers `{ ok: nodeOk }`. */
  nodeOk: boolean;
  /** What the next `workspace_pick` returns (null: the person cancelled). */
  nextPick: { path: string; label: string } | null;
  /** What `workspace_list` returns; `workspace_touch`/`workspace_forget` change it. */
  workspaces: {
    path: string;
    label: string;
    lastUsed: number;
    createdAt: number;
    usable: boolean;
  }[];
  /** All the text the store saw or holds: every store call and reply, and the conversations and entries now in it. */
  storeText(): Promise<string>;
}

/** An event of the Channel of `appserver_start` (src/coding/tauriTransport.ts documents them). */
export type AppServerEvent =
  | { kind: 'line'; text: string }
  | { kind: 'invalid'; reason: 'utf8' | 'too_large' }
  | { kind: 'stderr'; bytes: number }
  | { kind: 'close'; reason: 'exited' | 'signal' | 'stopped'; code?: number };

export interface AppServerStandIn {
  running: boolean;
  /** Every line the page wrote (after the stand-in's guard), in order. */
  written: string[];
  /** Called with each accepted line; answer with `emit`. */
  onLine: ((line: string) => void) | undefined;
  /** `appserver_start` rejects with this code (`not_found`, `io` ...) once, instead of starting. */
  failStart: string | undefined;
  /** Sends an event to the page's Channel (no-op while nothing runs). */
  emit(ev: AppServerEvent): void;
  /** The child ends by itself (it crashed): a `close` event, and it no longer runs. */
  end(reason: 'exited' | 'signal', code?: number): void;
  starts: number;
  stops: number;
}

const WRITE_METHODS = new Set([
  'initialize',
  'shutdown',
  'session.start',
  'session.resume',
  'session.list',
  'session.send',
  'session.interrupt',
  'session.undo',
  'session.setApproval',
  'session.setRoute',
  'session.close',
  'config.get',
  'trust.get',
]);

/** A small copy of the Rust write guard (appserver_guard.rs): enough to keep a test from sending what Rust refuses. */
function guardLine(line: unknown): string | undefined {
  if (typeof line !== 'string') return 'invalid';
  if (Buffer.byteLength(line) > 1_048_576) return 'too_large';
  if (/[\n\r\u0000]/.test(line)) return 'invalid';
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return 'invalid';
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'invalid';
  const o = v as Record<string, unknown>;
  if (o['jsonrpc'] !== '2.0') return 'invalid';
  if (typeof o['method'] === 'string')
    return WRITE_METHODS.has(o['method']) ? undefined : 'refused';
  const r = o['result'] as { decision?: unknown } | undefined;
  if (o['error'] !== undefined) return undefined;
  return r !== undefined && ['approve', 'reject', 'approve_always'].includes(String(r.decision))
    ? undefined
    : 'invalid';
}

const RELAY_COMMANDS = new Set(['relay_connection', 'relay_start']);

export async function installShell(context: BrowserContext, rig: Rig): Promise<Shell> {
  const store = new MemoryStore();
  const shell: Shell = {
    calls: [],
    unknownCommands: [],
    storeAvailable: true,
    relayMissing: false,
    tokenOverride: undefined,
    hold: undefined,
    store,
    failNext: new Map(),
    holdNext: new Map(),
    nodeOk: true,
    nextPick: null,
    workspaces: [],
    appServer: undefined as unknown as AppServerStandIn,
    async held() {
      const held = [];
      for (const c of await store.list()) held.push({ c, entries: await store.entries(c.id) });
      return held;
    },
    async storeText() {
      const held = await shell.held();
      return JSON.stringify({ calls: shell.calls.filter((c) => c.cmd.startsWith('store_')), held });
    },
  };

  // ---- the scripted child and its Channel ----
  let channelId: number | undefined;
  let channelIndex = 0;
  let channelPage: Page | undefined;
  let deliver: Promise<void> = Promise.resolve();
  const appServer: AppServerStandIn = {
    running: false,
    written: [],
    onLine: undefined,
    failStart: undefined,
    starts: 0,
    stops: 0,
    emit(ev) {
      const id = channelId;
      const page = channelPage;
      if (id === undefined || page === undefined || !appServer.running) return;
      const index = channelIndex++;
      deliver = deliver.then(() =>
        page
          .evaluate(
            ([i, n, m]) =>
              (
                window as unknown as { __e2eDeliver(a: number, b: number, c: unknown): void }
              ).__e2eDeliver(i as number, n as number, m),
            [id, index, ev] as const,
          )
          .catch(() => undefined),
      );
    },
    end(reason, code) {
      if (!appServer.running) return;
      appServer.emit(
        code === undefined ? { kind: 'close', reason } : { kind: 'close', reason, code },
      );
      appServer.running = false;
    },
  };
  shell.appServer = appServer;

  type Args = Record<string, unknown> & {
    id: string;
    title: string;
    route: string;
    now: number;
    conversationId: string;
    entry: Parameters<MemoryStore['append']>[0];
    patch: Parameters<MemoryStore['finish']>[1];
  };

  async function answer(cmd: string, raw: unknown): Promise<unknown> {
    const a = ((raw as { args?: unknown } | null)?.args ?? {}) as Args;
    if (RELAY_COMMANDS.has(cmd)) {
      await shell.hold;
      if (shell.relayMissing) throw 'not_found';
      let d: { base_url?: unknown; token?: unknown };
      try {
        d = JSON.parse(readFileSync(rig.relay.discoveryPath, 'utf8'));
      } catch {
        throw 'not_found';
      }
      // As the Rust command does (commands/relay.rs): relay.json plus an UNAUTHENTICATED health probe. A
      // relay.json left behind by a killed relay is not a relay: `not_found`.
      try {
        const r = await fetch(`${String(d.base_url)}/admin/v1/health`, {
          signal: AbortSignal.timeout(3_000),
        });
        if (!r.ok) throw new Error('unhealthy');
      } catch {
        throw 'not_found';
      }
      return { base_url: d.base_url, token: shell.tokenOverride ?? d.token, mode: 'attached' };
    }
    switch (cmd) {
      case 'appserver_start': {
        if (appServer.failStart !== undefined) {
          const code = appServer.failStart;
          appServer.failStart = undefined;
          throw code;
        }
        if (appServer.running) throw 'already_running';
        const m = /^__CHANNEL__:(\d+)$/.exec(
          String((raw as { onEvent?: unknown } | null)?.onEvent),
        );
        if (m === null) throw 'invalid';
        channelId = Number(m[1]);
        channelIndex = 0;
        appServer.running = true;
        appServer.starts++;
        return null;
      }
      case 'appserver_write': {
        if (!appServer.running) throw 'not_running';
        const line = (raw as { line?: unknown } | null)?.line;
        const refusal = guardLine(line);
        if (refusal !== undefined) throw refusal;
        appServer.written.push(line as string);
        // a child answers on its own time, never inside the write
        queueMicrotask(() => appServer.onLine?.(line as string));
        return null;
      }
      case 'appserver_stop': {
        appServer.stops++;
        const was = appServer.running;
        if (was) {
          appServer.emit({ kind: 'close', reason: 'stopped' });
          appServer.running = false;
        }
        return { exited: true, orphans: 'not_needed' };
      }
      case 'node_check':
        return { ok: shell.nodeOk, ...(shell.nodeOk ? { major: 22 } : {}) };
      case 'workspace_pick':
        return shell.nextPick;
      case 'workspace_check':
        return { isGit: false };
      case 'workspace_list':
        return shell.workspaces;
      case 'workspace_touch': {
        const path = (raw as { path?: unknown } | null)?.path;
        const w = shell.workspaces.find((x) => x.path === path);
        if (w === undefined) throw 'not_found';
        w.lastUsed += 1;
        return w;
      }
      case 'workspace_forget': {
        const path = (raw as { path?: unknown } | null)?.path;
        shell.workspaces = shell.workspaces.filter((x) => x.path !== path);
        return null;
      }
    }
    const held = shell.holdNext.get(cmd);
    if (held !== undefined) {
      shell.holdNext.delete(cmd);
      await held;
    }
    const refused = shell.failNext.get(cmd);
    if (refused !== undefined) {
      shell.failNext.delete(cmd);
      throw refused;
    }
    try {
      switch (cmd) {
        case 'store_status':
          return { available: shell.storeAvailable, recovered: 0 };
        case 'store_list':
          return await store.list();
        case 'store_create':
          return await store.create({ id: a.id, title: a.title, route: a.route }, a.now);
        case 'store_rename':
          await store.rename(a.id, a.title, a.now);
          return null;
        case 'store_set_route':
          await store.setRoute(a.id, a.route, a.now);
          return null;
        case 'store_remove':
          await store.remove(a.id);
          return null;
        case 'store_remove_all':
          await store.removeAll();
          return null;
        case 'store_entries':
          return await store.entries(a.conversationId);
        case 'store_append':
          return await store.append(a.entry, a.now);
        case 'store_finish':
          await store.finish(a.id, a.patch, a.now);
          return null;
        case 'store_recover_pending':
          return await store.recoverPending(a.now);
      }
    } catch (e) {
      throw e instanceof StoreError ? e.code : 'io';
    }
    shell.unknownCommands.push(cmd);
    throw 'io';
  }

  await context.exposeBinding('__e2eInvoke', async (source, cmd: string, argsJson: string) => {
    const args: unknown = JSON.parse(argsJson);
    if (cmd === 'appserver_start') channelPage = source.page;
    const call: Shell['calls'][number] = { cmd, args };
    shell.calls.push(call);
    try {
      const reply = await answer(cmd, args);
      call.reply = reply;
      return JSON.stringify({ ok: reply ?? null });
    } catch (e) {
      call.error = String(e);
      return JSON.stringify({ err: String(e) });
    }
  });
  // window.__TAURI_INTERNALS__ is what @tauri-apps/api's `invoke` calls.
  await context.addInitScript(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Tauri globals are untyped
    const w = window as unknown as Record<string, any>;
    let cb = 1;
    const callbacks = new Map<number, unknown>();
    w['__TAURI_INTERNALS__'] = {
      transformCallback(f: unknown) {
        const id = cb++;
        callbacks.set(id, f);
        return id;
      },
      unregisterCallback(id: number) {
        callbacks.delete(id);
      },
      convertFileSrc: (p: string) => p,
      async invoke(cmd: string, args: unknown) {
        if (cmd === 'plugin:event|listen') return cb++;
        const r = JSON.parse(await w['__e2eInvoke'](cmd, JSON.stringify(args ?? null)));
        if ('err' in r) throw r.err;
        return r.ok;
      },
    };
    w['__TAURI_EVENT_PLUGIN_INTERNALS__'] = { unregisterListener() {} };
    // what the Rust side does for a Channel: call the registered callback with { message, index }
    w['__e2eDeliver'] = (id: number, index: number, message: unknown) => {
      (callbacks.get(id) as ((m: unknown) => void) | undefined)?.({ message, index });
    };
  });
  return shell;
}
