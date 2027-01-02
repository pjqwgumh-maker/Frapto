// SPDX-License-Identifier: Apache-2.0
import {
  startFakeUpstream,
  startRealRelay,
  type FakeUpstream,
  type RunningRelay,
  type ScriptedReply,
} from '@frapto/relay-testkit';

/** The origin the UI is served from (`vite preview`, playwright.config.ts). Relay Desktop owns :4173. */
export const UI_ORIGIN = 'http://127.0.0.1:4174';

/** A real `frapto-relay` process in front of a scripted OpenAI-compatible upstream. */
export interface Rig {
  relay: RunningRelay;
  upstream: FakeUpstream;
  /** The second scripted upstream, only with `fallback: true`. */
  backup?: FakeUpstream;
  dispose(): Promise<void>;
}

export interface RigOptions {
  /** `[server] allowed_origins`. Default: the UI's origin. `[]` makes the relay refuse the page (CORS). */
  origins?: string[];
  /** Configure the route "main" (default). `false`: a relay with a provider and no route. */
  routes?: boolean;
  /** The first replies the upstream gives (see `rig.upstream.script`). */
  replies?: ScriptedReply[];
  /**
   * Add a second provider "bk" behind a second scripted upstream (`rig.backup`), as the route's second
   * target: when "up/m" fails the relay falls back to "bk/m" and says so in its response headers.
   */
  fallback?: boolean;
}

/**
 * config.toml for the relay: one keyless `openai-compat` provider "up" pointing at the fake upstream, the
 * route "main" (up/m) as `[defaults] chat`, and the UI's origin in `allowed_origins`. The relay picks its
 * own free port (`listen = "127.0.0.1:0"`; a restart writes the real one back).
 */
export function relayConfig(
  port: number,
  upstreamBaseUrl: string,
  o: RigOptions = {},
  backupBaseUrl?: string,
): string {
  const origins = o.origins ?? [UI_ORIGIN];
  const routes =
    o.routes === false
      ? ''
      : `
[[routes]]
name = "main"
targets = [{ model = "up/m" }${backupBaseUrl ? ', { model = "bk/m" }' : ''}]

[defaults]
chat = "main"
`;
  return `version = 1

[server]
listen = "127.0.0.1:${port}"
${origins.length > 0 ? `allowed_origins = ${JSON.stringify(origins)}\n` : ''}
[[providers]]
id = "up"
type = "openai-compat"
base_url = ${JSON.stringify(upstreamBaseUrl)}
keys = []
${
  backupBaseUrl
    ? `
[[providers]]
id = "bk"
type = "openai-compat"
base_url = ${JSON.stringify(backupBaseUrl)}
keys = []
`
    : ''
}${routes}`;
}

/**
 * Starts the fake upstream and the real relay (the binary from `FRAPTO_E2E_RELAY_BIN`, built once by the
 * global setup) under a throw-away FRAPTO_HOME. The testkit removes both when the process ends, and
 * `dispose()` does it now.
 */
export async function withRelay(o: RigOptions = {}): Promise<Rig> {
  const upstream = await startFakeUpstream();
  if (o.replies) upstream.script(o.replies);
  const backup = o.fallback ? await startFakeUpstream() : undefined;
  let relay: RunningRelay;
  try {
    relay = await startRealRelay({
      config: (port) => relayConfig(port, upstream.baseUrl, o, backup?.baseUrl),
    });
  } catch (e) {
    await upstream.stop();
    await backup?.stop();
    throw e;
  }
  return {
    relay,
    upstream,
    ...(backup ? { backup } : {}),
    async dispose() {
      await relay.dispose();
      await upstream.stop();
      await backup?.stop();
    },
  };
}
