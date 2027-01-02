// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import type { BrowserContext } from '@playwright/test';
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
  /** All the text the store saw or holds: every store call and reply, and the conversations and entries now in it. */
  storeText(): Promise<string>;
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

  await context.exposeFunction('__e2eInvoke', async (cmd: string, argsJson: string) => {
    const args: unknown = JSON.parse(argsJson);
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
  });
  return shell;
}
