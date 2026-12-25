// SPDX-License-Identifier: Apache-2.0
import { log } from './mockRelay';
import type { MockAnswer, MockCall, MockData } from './mockRelay';

export const SECRET_MESSAGE = 'e2e-message-needle-5521';

const at = (seq: number, target: string, key: string, ms: number, cls?: string) => ({
  seq,
  target,
  key_name: key,
  duration_ms: ms,
  ...(cls ? { class: cls } : {}),
});

export interface Scenario {
  routes: { name: string; category: string; targets: { model: string }[] }[];
  /** What the chat answers. */
  chat: 'direct' | 'fallback' | 'all_failed' | 'timeout';
  defaultChat?: string;
}

export const mainRoute = {
  name: 'main',
  category: 'chat',
  strategy: 'priority',
  targets: [{ model: 'groq/llama-3.3-70b' }, { model: 'gemini/gemini-2.0-flash' }],
};

const logs = {
  fallback: log('req_e2e', 200),
  all_failed: log('req_e2e', 503),
};

export function testChatApi(s: Scenario): MockData {
  const handle = (c: MockCall): MockAnswer | undefined => {
    if (c.method === 'GET' && c.path === '/admin/v1/routes')
      return { status: 200, body: { routes: s.routes, etag: '"r1"' } };
    if (c.method === 'GET' && c.path === '/admin/v1/config')
      return {
        status: 200,
        body: {
          config: { version: 1, ...(s.defaultChat ? { defaults: { chat: s.defaultChat } } : {}) },
          etag: '"r1"',
          active_etag: '"r1"',
          valid: true,
        },
        headers: { etag: '"r1"' },
      };
    if (c.method === 'GET' && c.path === '/admin/v1/logs/req_e2e') {
      if (s.chat === 'direct')
        return {
          status: 200,
          body: {
            ...logs.fallback,
            attempts: [at(1, 'groq/llama-3.3-70b', 'groq-main', 420)],
          },
        };
      if (s.chat === 'fallback')
        return {
          status: 200,
          body: {
            ...logs.fallback,
            target: 'gemini/gemini-2.0-flash',
            attempts: [
              at(1, 'groq/llama-3.3-70b', 'groq-main', 38, 'rate_limited'),
              at(2, 'gemini/gemini-2.0-flash', 'gemini-free-1', 612),
            ],
          },
        };
      return {
        status: 200,
        body: {
          ...logs.all_failed,
          target: '',
          class: 'all_targets_failed',
          attempts: [
            at(1, 'groq/llama-3.3-70b', 'groq-main', 38, 'auth'),
            at(2, 'gemini/gemini-2.0-flash', 'gemini-free-1', 44, 'quota_exhausted'),
          ],
        },
      };
    }
    if (c.method === 'POST' && c.path === '/v1/chat/completions') {
      const h = { 'x-frapto-request-id': 'req_e2e' };
      if (s.chat === 'timeout')
        return { status: 504, body: { error: { type: 'timeout', message: 'upstream timed out' } } };
      if (s.chat === 'all_failed')
        return {
          status: 503,
          headers: h,
          body: { error: { type: 'all_targets_failed', message: 'every target failed' } },
        };
      const fb = s.chat === 'fallback';
      return {
        status: 200,
        headers: {
          ...h,
          'x-frapto-target': fb ? 'gemini/gemini-2.0-flash' : 'groq/llama-3.3-70b',
          ...(fb ? { 'x-frapto-fallback-reason': 'groq:rate_limited' } : {}),
        },
        body: {
          choices: [
            {
              message: {
                role: 'assistant',
                content: fb
                  ? 'Pong. The first target was rate limited, so this answer came from the second one in the list.'
                  : 'Pong.',
              },
            },
          ],
        },
      };
    }
    return undefined;
  };
  return { handle };
}

/** First-run: how far setup has come (0 nothing, 1 key, 2 plus provider, 3 plus route). */
export function firstRunApi(stage: 0 | 1 | 2 | 3): MockData {
  const key = {
    id: 'key_groqmain0000000',
    ref: 'keychain:groq-main',
    name: 'groq-main',
    scheme: 'keychain',
    backend: 'keychain',
    masked: '…a91f',
    available: true,
    disabled: false,
    orphan: false,
    providers: [],
  };
  const provider = {
    id: 'groq',
    type: 'openai-compat',
    category: 'chat',
    base_url: 'https://api.groq.com/openai/v1',
    keys: ['keychain:groq-main'],
    effective: { category: 'chat', base_url: 'https://api.groq.com/openai/v1' },
  };
  const route = {
    name: 'main',
    category: 'chat',
    strategy: 'priority',
    targets: [{ model: 'groq/llama-3.3-70b' }],
  };
  const handle = (c: MockCall): MockAnswer | undefined => {
    if (c.method !== 'GET') return undefined;
    if (c.path === '/admin/v1/keys')
      return { status: 200, body: { keys: stage >= 1 ? [key] : [] } };
    if (c.path === '/admin/v1/providers')
      return { status: 200, body: { providers: stage >= 2 ? [provider] : [], etag: '"p1"' } };
    if (c.path === '/admin/v1/routes')
      return { status: 200, body: { routes: stage >= 3 ? [route] : [], etag: '"r1"' } };
    return undefined;
  };
  return { handle, logs: [] };
}
