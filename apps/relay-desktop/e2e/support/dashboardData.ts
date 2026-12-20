// SPDX-License-Identifier: Apache-2.0
import { healthDeep, log } from './mockRelay';

const k = (
  id: string,
  name: string,
  state: 'ok' | 'cooling' | 'invalid' | 'disabled',
  extra: Record<string, unknown> = {},
) => ({
  id,
  name,
  scheme: 'keychain',
  state,
  failures: state === 'ok' ? 0 : 4,
  disabled: state === 'disabled',
  ...extra,
});

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000 + 15_000).toISOString();

/** Twelve keys over four providers: cooling, rejected and turned-off ones mixed in, some names very long. */
export const busyHealth = {
  ...healthDeep,
  config: { etag: '"b"', active_etag: '"a"', in_sync: false },
  providers: [
    {
      id: 'groq',
      type: 'openai',
      category: 'chat',
      status: 'ok',
      keys: [k('k1', 'groq-main', 'ok'), k('k2', 'groq-backup', 'ok')],
    },
    {
      id: 'gemini',
      type: 'gemini',
      category: 'chat',
      status: 'degraded',
      keys: [
        k('k3', 'gemini-free-1', 'cooling', {
          until: inMinutes(12),
          last_error_class: 'rate_limited',
        }),
        k('k4', 'gemini-free-2', 'cooling', {
          until: inMinutes(2),
          last_error_class: 'rate_limited',
        }),
        k('k5', 'gemini-free-3', 'ok'),
        k(
          'k6',
          'gemini-無料枠のとても長いキーの名前-その四-番号-0123456789-abcdefghijklmnop',
          'ok',
        ),
      ],
    },
    {
      id: 'openrouter-with-a-rather-long-provider-id',
      type: 'openai',
      category: 'chat',
      status: 'down',
      keys: [
        k('k7', 'or-key-1', 'invalid', { last_error_class: 'auth' }),
        k('k8', 'or-key-2', 'disabled'),
        k('k9', 'or-key-3', 'invalid', { last_error_class: 'auth' }),
      ],
    },
    {
      id: 'mistral',
      type: 'openai',
      category: 'chat',
      status: 'ok',
      keys: [
        k('k10', 'mistral-1', 'ok'),
        k('k11', 'mistral-2', 'cooling', { until: inMinutes(45), last_error_class: 'quota' }),
        k('k12', 'mistral-3', 'ok'),
      ],
    },
  ],
};

const fork = [
  {
    seq: 1,
    target: 'groq/llama-3.3-70b',
    key_name: 'groq-main',
    class: 'rate_limited',
    duration_ms: 38,
  },
  { seq: 2, target: 'gemini/gemini-2.0-flash', key_name: 'gemini-free-3', duration_ms: 612 },
];

/** `n` requests spread over the last hour, a few of them fallbacks and failures. Oldest id is r0. */
export function requests(n: number) {
  const base = Date.now() - 60 * 60_000;
  return Array.from({ length: n }, (_, i) => {
    const r = log(`r${i}`, i % 17 === 11 ? 502 : 200) as Record<string, unknown>;
    r['received_at'] = new Date(base + (i * 60 * 60_000) / Math.max(n, 1)).toISOString();
    r['latency_ms'] = 180 + ((i * 37) % 900);
    if (i % 17 === 11) {
      r['class'] = 'all_targets_failed';
      r['attempts'] = fork.map((a) => ({ ...a, class: a.class ?? 'upstream_5xx' }));
    } else if (i % 7 === 3) r['attempts'] = fork;
    else r['attempts'] = [{ ...fork[1], seq: 1 }];
    return r;
  }).reverse(); // the API returns the newest first
}
