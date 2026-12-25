// SPDX-License-Identifier: Apache-2.0
//
// Runs discoverRelay against the REAL frapto-relay binary (built with `go build` by relay-testkit, or
// FRAPTO_E2E_RELAY_BIN). It needs the Go toolchain, so it is not part of `pnpm test` (the unit job runs
// on three OSes without Go); run it with `pnpm --filter @frapto/relay-client test:real`. CI runs it
// in the e2e job (`pnpm e2e:cli`).
import { afterEach, describe, expect, it } from 'vitest';
import { discoverRelay } from './discovery';
import { RelayUnavailableError } from './errors';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function failure(p: Promise<unknown>): Promise<RelayUnavailableError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RelayUnavailableError);
    return e as RelayUnavailableError;
  }
  throw new Error('expected discoverRelay to reject');
}

describe('discoverRelay against the real frapto-relay (launched by relay-testkit)', () => {
  it('reads the real relay.json, follows a restart and a crash', async () => {
    const { buildRelay, startFakeUpstream, startRealRelay, upstreamRelayConfig } =
      await import('@frapto/relay-testkit');
    await buildRelay();
    const up = await startFakeUpstream();
    cleanups.push(() => up.stop());
    const relay = await startRealRelay({ config: (p) => upstreamRelayConfig(p, up.baseUrl) });
    cleanups.push(() => relay.dispose());
    // The real relay writes the same layout; the testkit's HOME is not ours.
    const opts = { env: { FRAPTO_HOME: relay.home }, home: '/nonexistent-home' };

    const c = await discoverRelay(opts);
    expect(c.source).toBe('file');
    expect(c.baseUrl).toBe(relay.baseUrl);
    expect(c.token.reveal()).toBe(relay.token);
    expect(c.token.reveal()).toMatch(/^frl_/);
    expect(c.warnings).toEqual([]); // the relay writes 0600
    expect(typeof c.pid).toBe('number');
    expect(typeof c.mode).toBe('string');
    expect(typeof c.relayVersion).toBe('string');
    expect(JSON.stringify(c)).not.toContain(relay.token);

    // the revealed token really is the one the relay accepts, and a wrong one is not
    const models = (t: string) =>
      fetch(`${c.baseUrl}/v1/models`, {
        headers: { authorization: `Bearer ${t}` },
        redirect: 'error',
      });
    expect((await models(c.token.reveal())).status).toBe(200);
    expect((await models(`${c.token.reveal()}x`)).status).toBe(401);

    // the identity check passes on the real relay's own health answer (and relay.json's relay_version matches it)
    const health = await fetch(`${c.baseUrl}/admin/v1/health`);
    expect(health.headers.get('content-type')).toMatch(/json/);
    expect(await health.json()).toEqual({ status: 'ok', version: c.relayVersion });

    // the environment path against the same relay
    const viaEnv = await discoverRelay({
      env: {
        FRAPTO_HOME: '/nonexistent',
        FRAPTO_RELAY_URL: relay.baseUrl,
        FRAPTO_RELAY_TOKEN: relay.token,
      },
    });
    expect(viaEnv.source).toBe('env');
    expect(viaEnv.token.reveal()).toBe(relay.token);

    // a restart issues a new token and a new pid; discovery follows it
    const before = c.token.reveal();
    await relay.restart();
    const again = await discoverRelay(opts);
    expect(again.token.reveal()).toBe(relay.token);
    expect(again.token.reveal()).not.toBe(before);

    // a crash leaves relay.json behind: the pid check says not_running
    await relay.kill();
    const e = await failure(discoverRelay(opts));
    expect(e.reason).toBe('not_running');
    expect(e.detail).toBe('stale_pid');
    expect(e.message).toContain('frapto-relay serve');
    expect(JSON.stringify(e.message)).not.toContain(relay.token);
  }, 120_000);
});
