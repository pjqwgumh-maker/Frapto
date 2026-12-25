// SPDX-License-Identifier: Apache-2.0
//
// A fake Relay for fast unit tests: the same HTTP surface the Frapto CLI uses
// (health, chat completions with a Bearer token), driven by a script. It
// copies the real relay's observable behaviour (401 body, SSE framing,
// X-Frapto-* header names); realRelay.test.ts checks those against the real
// binary so the fake cannot drift unnoticed.

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { json, startScriptedServer } from './scriptedServer';
import type { RecordedRequest, ScriptedReply } from './scripted';

export interface FakeRelay {
  baseUrl: string;
  token: string;
  requests: RecordedRequest[];
  /** One reply is consumed per chat call; the last one repeats. Scripting again starts over. */
  script(replies: ScriptedReply[]): void;
  /** Replaces the token the server accepts (a rotation). Open calls are not affected. */
  setToken(t: string): void;
  /** Writes `<home>/run/relay.json` as the real relay does and returns its path. */
  writeDiscovery(home: string, o?: { pid?: number; version?: number; baseUrl?: string }): string;
  stop(): Promise<void>;
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** "frl_" + 43 base62 characters, the shape of relay/internal/discovery/token.go. */
function relayShapedToken(): string {
  const bytes = randomBytes(43);
  let s = 'frl_';
  for (const b of bytes) s += BASE62[b % 62];
  return s;
}

/** The scheme is compared case-insensitively, as relay/internal/server/middleware.go does. */
function bearer(headers: Record<string, string>): string | undefined {
  const h = headers['authorization'];
  if (h === undefined) return undefined;
  const i = h.indexOf(' ');
  if (i < 0 || h.slice(0, i).toLowerCase() !== 'bearer') return undefined;
  return h.slice(i + 1);
}

export async function startFakeRelay(o: { token?: string } = {}): Promise<FakeRelay> {
  let token = o.token ?? relayShapedToken();
  let n = 0;
  const server = await startScriptedServer({
    resultHeaders: () => ({
      'x-frapto-request-id': `req-${(++n).toString(36)}`,
      'x-frapto-route': 'main',
      'x-frapto-target': 'fake/model',
      'x-frapto-attempts': '1',
    }),
    frapto: () => ({ route: 'main', target: 'fake/model', attempts: 1 }),
    streamErrorChunk: true,
    guardChat: (req) => {
      const t = bearer(req.headers);
      if (t !== undefined && t !== '' && t === token) return undefined;
      // The same body for "no token" and "wrong token", and never the token itself.
      return {
        status: 401,
        body: { error: { type: 'unauthorized', message: 'missing or invalid token' } },
      };
    },
    route: (req, res) => {
      if (req.method === 'GET' && req.path === '/admin/v1/health') {
        json(res, 200, { status: 'ok', version: '0.0.0-fake' });
        return true;
      }
      return false;
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  return {
    baseUrl,
    get token() {
      return token;
    },
    requests: server.requests,
    script: server.script,
    setToken(t) {
      token = t;
    },
    writeDiscovery(home, w = {}) {
      const dir = join(home, 'run');
      const path = join(dir, 'relay.json');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = join(dir, `.relay-${randomBytes(4).toString('hex')}.tmp`);
      const info = {
        version: w.version ?? 1,
        pid: w.pid ?? process.pid,
        base_url: w.baseUrl ?? baseUrl,
        token,
        relay_version: '0.0.0-fake',
        mode: 'daemon',
        started_at: new Date().toISOString(),
      };
      try {
        writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, path);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
      return path;
    },
    stop: server.stop,
  };
}
