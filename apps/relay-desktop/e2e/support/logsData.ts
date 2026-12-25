// SPDX-License-Identifier: Apache-2.0
import { log } from './mockRelay';

type Attempt = {
  seq: number;
  target: string;
  key_name: string;
  class?: string;
  duration_ms: number;
};
const at = (seq: number, target: string, key: string, ms: number, cls?: string): Attempt => ({
  seq,
  target,
  key_name: key,
  duration_ms: ms,
  ...(cls ? { class: cls } : {}),
});

const LONG =
  'openrouter-with-a-rather-long-provider-id/meta-llama-3.3-70b-instruct-free-version-2024-12-extended';
const JA = 'ルート-とても長い日本語の名前-その二-番号-0123456789';

/** The shapes a request can have: served at once, 429 then served, three failures then served, all failed, canceled. */
const shapes: ((i: number) => Record<string, unknown>)[] = [
  () => ({ attempts: [at(1, 'groq/llama-3.3-70b', 'groq-main', 420)] }),
  () => ({
    target: 'gemini/gemini-2.0-flash',
    attempts: [
      at(1, 'groq/llama-3.3-70b', 'groq-main', 38, 'rate_limited'),
      at(2, 'gemini/gemini-2.0-flash', 'gemini-free-1', 612),
    ],
  }),
  () => ({
    target: LONG,
    route: JA,
    attempts: [
      at(1, 'groq/llama-3.3-70b', 'groq-main', 38, 'rate_limited'),
      at(
        2,
        'gemini/gemini-2.0-flash',
        'gemini-free-無料枠のとても長いキー名-0123456789',
        90,
        'timeout',
      ),
      at(3, 'mistral/mistral-small', 'mistral-1', 51, 'server'),
      at(4, LONG, 'or-key-1', 1840),
    ],
  }),
  () => ({
    target: '',
    status: 503,
    class: 'all_targets_failed',
    attempts: [
      at(1, 'groq/llama-3.3-70b', 'groq-main', 38, 'rate_limited'),
      at(2, 'gemini/gemini-2.0-flash', 'gemini-free-1', 44, 'quota_exhausted'),
      at(3, 'mistral/mistral-small', 'mistral-1', 12, 'auth'),
    ],
  }),
  () => ({
    target: '',
    status: 499,
    class: 'client_canceled',
    attempts: [at(1, 'groq/llama-3.3-70b', 'groq-main', 1200)],
  }),
  () => ({
    status: 502,
    class: 'upstream_error',
    attempts: [
      at(1, 'x/some-new-model', 'k1', 30, 'rate_limited_by_vendor_x'),
      at(2, 'gemini/gemini-2.0-flash', '', 0, 'key_disabled'),
    ],
  }),
];

/** `n` requests over today, newest first; the shape cycles so every kind shows up. */
export function logRows(n: number) {
  const end = Date.now() - 20_000;
  return Array.from({ length: n }, (_, k) => {
    const i = n - 1 - k; // oldest has the lowest index
    const shape = shapes[(i * 7) % shapes.length] as (i: number) => Record<string, unknown>;
    const base = log(`req_${String(i).padStart(5, '0')}`, 200) as Record<string, unknown>;
    return {
      ...base,
      received_at: new Date(end - k * 4_000).toISOString(),
      latency_ms: 180 + ((i * 37) % 900),
      status: 200,
      ...shape(i),
    };
  });
}

export function byId(rows: unknown[], id: string) {
  return (rows as { id: string }[]).find((r) => r.id === id);
}
