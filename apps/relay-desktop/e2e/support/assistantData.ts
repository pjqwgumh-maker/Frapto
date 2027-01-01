// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { healthDeep, log, RELAY, TOKEN } from './mockRelay';
import type { MockAnswer, MockCall, MockData } from './mockRelay';

/** A credential-looking value placed where the relay would keep a hand-written secret. It must never leave. */
export const PLANTED = 'sk-' + 'PLANTEDe2eSecret0123456789abcd';

export const routeList = (names: string[] = ['fast', 'main']) =>
  names.map((name) => ({
    name,
    category: 'chat',
    strategy: 'priority',
    targets: [{ model: 'groq/llama-3.3-70b' }, { model: 'gemini/gemini-2.0-flash' }],
  }));

export interface AssistantScenario {
  routes?: string[];
  /** Calls the relay saw that change something (must stay empty). */
  writes?: string[];
}

/** The read side of the Admin API, as much as the assistant asks for. Writes are recorded, never answered. */
export function assistantApi(s: AssistantScenario = {}): MockData {
  const writes = s.writes ?? [];
  const handle = (c: MockCall): MockAnswer | undefined => {
    if (c.method !== 'GET') {
      writes.push(`${c.method} ${c.path}`);
      return undefined;
    }
    if (c.path === '/admin/v1/routes')
      return { status: 200, body: { routes: routeList(s.routes), etag: '"r1"' } };
    if (c.path === '/admin/v1/config')
      return {
        status: 200,
        headers: { etag: '"c1"' },
        body: {
          config: {
            version: 1,
            server: { listen: '127.0.0.1:4141' },
            providers: [
              {
                id: 'groq',
                type: 'openai-compat',
                base_url: 'https://api.groq.com/openai/v1',
                keys: ['keychain:groq-main'],
              },
            ],
            routes: routeList(s.routes),
            defaults: { chat: 'fast' },
          },
          etag: '"c1"',
          active_etag: '"c1"',
          valid: true,
          problems: [],
          warnings: [],
        },
      };
    if (c.path === '/admin/v1/providers')
      return {
        status: 200,
        body: {
          providers: [
            {
              id: 'groq',
              type: 'openai-compat',
              base_url: 'https://api.groq.com/openai/v1',
              category: 'chat',
              keys: ['keychain:groq-main'],
              effective: {},
            },
          ],
          etag: '"p1"',
        },
      };
    if (c.path === '/admin/v1/keys')
      return {
        status: 200,
        body: {
          keys: [
            {
              id: 'key_1',
              ref: 'keychain:groq-main',
              name: 'groq-main',
              scheme: 'keychain',
              backend: 'keychain',
              masked: PLANTED.slice(0, 6) + '…' + PLANTED.slice(-4),
              available: true,
              disabled: false,
              orphan: false,
              providers: [{ provider: 'groq', state: 'ok' }],
            },
          ],
        },
      };
    return undefined;
  };
  return { health: healthDeep, logs: [log('r1', 200), log('r2', 502)], handle };
}

export interface ChatAnswer {
  status: number;
  body: unknown;
}
export const reply = (content: string): ChatAnswer => ({
  status: 200,
  body: { choices: [{ message: { role: 'assistant', content } }] },
});

export interface ChatControl {
  /** Every chat request body the relay received (what left the machine). */
  seen: { body: string; authorization: string }[];
  /** What the next chat answers. 'hang' keeps the request open until `release()`. */
  next: ChatAnswer | 'hang' | 'drop';
  release(): void;
}

/**
 * Takes over POST /v1/chat/completions on the mock relay. Registered after `mockRelay`, so it wins;
 * everything else (including the CORS preflight) falls through to it.
 */
export async function chatRoute(
  page: Page,
  first: ChatAnswer | 'hang' | 'drop',
): Promise<ChatControl> {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const ctl: ChatControl = { seen: [], next: first, release: () => release() };
  await page.route(`${RELAY}/v1/chat/completions`, async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.fallback();
    ctl.seen.push({
      body: req.postData() ?? '',
      authorization: req.headers()['authorization'] ?? '',
    });
    const next = ctl.next;
    if (next === 'hang') await held;
    if (next === 'drop') return route.abort('connectionreset');
    const a = next === 'hang' ? reply('late') : next;
    return route.fulfill({
      status: a.status,
      headers: {
        'access-control-allow-origin': 'http://127.0.0.1:4173',
        'access-control-expose-headers': 'x-frapto-request-id',
        'content-type': 'application/json',
        'x-frapto-request-id': 'req_e2e_assistant',
      },
      body: JSON.stringify(a.body),
    });
  });
  return ctl;
}

export { TOKEN };
