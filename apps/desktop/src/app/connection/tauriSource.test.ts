// SPDX-License-Identifier: Apache-2.0
import { Secret } from '@frapto/api-client';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { SourceError } from './source';
import { tauriSource } from './tauriSource';

const TOKEN = 'frl_TOKEN_from_relay_json_4711';
const reply = (over: Record<string, unknown> = {}) => ({
  base_url: 'http://127.0.0.1:4141',
  token: TOKEN,
  mode: 'attached',
  ...over,
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SourceError);
    return (e as SourceError).code;
  }
  throw new Error('expected a rejection');
};

describe('tauriSource', () => {
  it('reads relay_connection with no arguments and wraps the token in Secret', async () => {
    const invoke = vi.fn().mockResolvedValue(reply());
    const a = await tauriSource(invoke).read();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]).toEqual(['relay_connection']); // nothing else is sent to Rust
    expect(a).toMatchObject({ baseUrl: 'http://127.0.0.1:4141', mode: 'attached', owned: false });
    expect(a.token).toBeInstanceOf(Secret);
    expect(a.token.reveal()).toBe(TOKEN);
  });

  it('the token is wrapped in Secret and masked by String(), JSON.stringify and util.inspect', async () => {
    const src = tauriSource(vi.fn().mockResolvedValue(reply({ mode: 'owned' })));
    const a = await src.read();
    expect(String(a.token)).toBe('[redacted]');
    for (const text of [
      JSON.stringify(a),
      inspect(a, { depth: null, showHidden: true }),
      `${JSON.stringify({ a })}`,
      JSON.stringify(src), // the source object itself keeps nothing
      inspect(src, { depth: null, showHidden: true }),
    ]) {
      expect(text).not.toContain(TOKEN);
    }
  });

  it('read() asks Rust every time: a rotated token or a relay on another port is picked up', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(reply({ token: 'old' }))
      .mockResolvedValueOnce(reply({ token: 'new', base_url: 'http://127.0.0.1:5252' }));
    const src = tauriSource(invoke);
    expect((await src.read()).token.reveal()).toBe('old');
    const b = await src.read();
    expect(b.token.reveal()).toBe('new');
    expect(b.baseUrl).toBe('http://127.0.0.1:5252');
  });

  it('start() calls relay_start and reports an owned relay', async () => {
    const invoke = vi.fn().mockResolvedValue(reply({ mode: 'owned' }));
    const src = tauriSource(invoke);
    expect(src.start).toBeTypeOf('function');
    const a = await src.start!();
    expect(invoke.mock.calls).toEqual([['relay_start']]);
    expect(a).toMatchObject({ mode: 'owned', owned: true });
  });

  it('tauriSource maps a missing relay to relay_missing', async () => {
    // The Rust code `not_found` is kept as a code; the provider turns it into relay_missing (see
    // ConnectionProvider.test.tsx). Here: the code survives, nothing else does.
    const src = tauriSource(vi.fn().mockRejectedValue('not_found'));
    expect(await codeOf(src.read())).toBe('not_found');
    expect(await codeOf(tauriSource(vi.fn().mockRejectedValue('auth')).read())).toBe('auth');
    expect(await codeOf(tauriSource(vi.fn().mockRejectedValue('timeout')).start!())).toBe(
      'timeout',
    );
    expect(await codeOf(tauriSource(vi.fn().mockRejectedValue('start_failed')).start!())).toBe(
      'start_failed',
    );
  });

  it('tauriSource never puts the command error text into state', async () => {
    const PATH = '/home/alice/.local/share/frapto/run/relay.json';
    const hostile: unknown[] = [
      `could not read ${PATH}: token=${TOKEN}`,
      new Error(`boom ${PATH} ${TOKEN}`),
      { message: `${PATH} ${TOKEN}`, code: 'not_found' },
      ` not_found`, // a code with anything around it is not a code
      'not_found: /x',
      'NOT_FOUND',
      'invalid', // the page's own codes do not come from Rust
      'unavailable',
      42,
      null,
      undefined,
      ['not_found'],
    ];
    for (const rejection of hostile) {
      const src = tauriSource(vi.fn().mockRejectedValue(rejection));
      for (const p of [src.read(), src.start!()]) {
        let caught: unknown;
        try {
          await p;
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(SourceError);
        const e = caught as SourceError;
        expect(e.code).toBe('unavailable');
        const everything = [
          e.message,
          e.name,
          String(e),
          JSON.stringify(e),
          inspect(e, { depth: null, showHidden: true }),
          e.stack ?? '',
        ].join('|');
        expect(everything).not.toContain(TOKEN);
        expect(everything).not.toContain(PATH);
        expect(e.cause).toBeUndefined();
      }
    }
  });

  it('a command that throws instead of rejecting is the same fixed failure', async () => {
    const src = tauriSource(() => {
      throw new Error(`sync ${TOKEN}`);
    });
    expect(await codeOf(src.read())).toBe('unavailable');
  });

  it('refuses a reply that is not a loopback address with a token, and says only "invalid"', async () => {
    const bad: unknown[] = [
      reply({ base_url: 'http://evil.example:4141' }),
      reply({ base_url: 'http://192.168.0.5:4141' }),
      reply({ base_url: 'https://127.0.0.1:4141' }),
      reply({ base_url: 'http://[::1]:4141' }),
      reply({ base_url: 'http://user:pw@127.0.0.1:4141' }),
      reply({ base_url: 'http://127.0.0.1:4141/x?y=1' }),
      reply({ base_url: 42 }),
      reply({ token: '' }),
      reply({ token: 7 }),
      reply({ mode: 'daemon' }),
      reply({ mode: undefined }),
      { base_url: 'http://127.0.0.1:1', mode: 'attached' },
      'http://127.0.0.1:4141',
      null,
      [],
      42,
    ];
    for (const r of bad) {
      expect(await codeOf(tauriSource(vi.fn().mockResolvedValue(r)).read())).toBe('invalid');
    }
  });

  it('keeps only base_url, token and mode of what Rust sent', async () => {
    const a = await tauriSource(
      vi.fn().mockResolvedValue(reply({ pid: 9, path: '/x/relay.json', extra: { token: TOKEN } })),
    ).read();
    expect(Object.keys(a).sort()).toEqual(['baseUrl', 'mode', 'owned', 'token']);
  });
});
