// SPDX-License-Identifier: Apache-2.0
import type { Page, Route } from '@playwright/test';
import type { Rig } from './relay';

/**
 * A gateway between the page and the real relay, for the calls a relay itself never makes: a 504, 502 or 408
 * from a proxy that gave up waiting, or a connection that dies while the request is in flight. It sits in the
 * page's network layer (Playwright routing) and only ever changes what the PAGE sees.
 *
 * `forward: true` (the default) sends the request on to the real relay first and waits for its whole answer,
 * so the relay and the scripted upstream DID do the work, and only then the page is given the failure. That is
 * what a real gateway timeout is: the outcome is unknown because the work may have been done and billed.
 * `forward: false` fails the call before the relay sees it.
 *
 * Every chat POST that reaches the gateway is counted in `calls`, whatever it did with it, so a test can prove
 * a failure was never sent again (`calls` is 1) and what the relay and the upstream each received.
 */
export interface Gateway {
  /** The chat POSTs the page made, in order (a preflight is not counted). */
  calls: { body: unknown; answered: string }[];
  /** Restores the direct path. */
  off(): Promise<void>;
}

export type Failure =
  | { kind: 'status'; status: 408 | 429 | 500 | 502 | 503 | 504; forward?: boolean }
  | { kind: 'network'; forward?: boolean };

export interface GatewayPlan {
  /** What to do with the n-th chat POST (0-based). `undefined`: let it through untouched. */
  failures: (Failure | undefined)[];
}

const CHAT_PATH = '/v1/chat/completions';

export async function gateway(page: Page, rig: Rig, plan: GatewayPlan): Promise<Gateway> {
  const calls: Gateway['calls'] = [];
  const base = rig.relay.baseUrl;
  const pattern = (url: URL) => url.origin === new URL(base).origin && url.pathname === CHAT_PATH;

  const handler = async (route: Route): Promise<void> => {
    const req = route.request();
    if (req.method() !== 'POST') {
      await route.fallback(); // the CORS preflight goes to the real relay
      return;
    }
    const n = calls.length;
    const failure = plan.failures[n];
    const call: Gateway['calls'][number] = { body: safeJson(req.postData()), answered: 'passed' };
    calls.push(call);
    if (!failure) {
      await route.fallback();
      return;
    }
    // Forward first: the relay (and the upstream behind it) does the whole job, then the answer is lost.
    let allow = 'http://127.0.0.1:4174';
    if (failure.forward !== false) {
      const real = await route.fetch();
      allow = real.headers()['access-control-allow-origin'] ?? allow;
    }
    if (failure.kind === 'network') {
      call.answered = failure.forward === false ? 'network error, not forwarded' : 'network error';
      await route.abort('connectionreset');
      return;
    }
    call.answered = `${failure.status}${failure.forward === false ? ' not forwarded' : ''}`;
    await route.fulfill({
      status: failure.status,
      contentType: 'text/plain',
      headers: { 'access-control-allow-origin': allow, vary: 'Origin' },
      body: 'gateway gave up',
    });
  };
  await page.route(pattern, handler);
  return {
    calls,
    async off() {
      await page.unroute(pattern, handler);
    },
  };
}

function safeJson(text: string | null): unknown {
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return text;
  }
}
