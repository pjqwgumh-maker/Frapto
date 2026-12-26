// SPDX-License-Identifier: Apache-2.0
//
// What the relay does when an upstream fails, as the CLI shows it: fallback to the next target, an upstream that goes
// silent, a relay that dies mid-answer.
import { afterEach, describe, expect, it } from 'vitest';
import {
  chats,
  disposeAll,
  messagesOf,
  say,
  startCuttingProxy,
  startStack,
  until,
} from './helpers.ts';

afterEach(disposeAll);

describe('fallback and failures through the real relay', () => {
  it('a 429 from the first provider falls back to the second: the answer arrives and --verbose names the route', async () => {
    const s = await startStack({ providers: ['bad', 'good'] });
    const [bad, good] = s.upstreams;
    bad!.script([{ kind: 'http_error', status: 429, body: { error: { message: 'slow down' } } }]);
    good!.script([say('answered by the second provider')]);
    const r = await s.run(['-p', '--verbose', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('answered by the second provider\n');
    expect(r.stderr).toMatch(/\[relay\] route=main target=good\/m fallback=bad:rate_limited/);
    expect(chats(bad!).length).toBeGreaterThan(0);
    expect(chats(good!)).toHaveLength(1);
  });

  it('a 500 falls back as well, and --output-format json carries the fallback reason', async () => {
    const s = await startStack({ providers: ['bad', 'good'] });
    s.upstreams[0]!.script([
      { kind: 'http_error', status: 500, body: { error: { message: 'boom' } } },
    ]);
    s.upstreams[1]!.script([say('ok')]);
    const r = await s.run(['-p', '--output-format', 'json', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      result: 'ok',
      relay: { route: 'main', target: 'good/m', fallback_reason: 'bad:server' },
    });
  });

  it('every provider failing is an error with exit 1 that says what the relay refused', async () => {
    const s = await startStack({ providers: ['bad', 'worse'] });
    for (const u of s.upstreams)
      u.script([{ kind: 'http_error', status: 503, body: { error: { message: 'down' } } }]);
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/all_targets_failed|all targets failed/);
    expect(r.stderr).not.toContain(s.relay.token);
    expect(r.stderr).not.toContain(s.providerKey);
  });

  it('a provider that rejects the request (400) is not retried elsewhere and the error carries its text', async () => {
    const s = await startStack({ providers: ['strict', 'other'] });
    s.upstreams[0]!.script([relayErrorLike('context too long for this model')]);
    s.upstreams[1]!.script([say('should not be asked')]);
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('context too long for this model');
    expect(chats(s.upstreams[1]!)).toHaveLength(0);
  });

  it('an upstream that stalls mid-answer: the relay times it out, the CLI retries once and shows only the retried answer', async () => {
    const s = await startStack({ policy: 'stream_idle_timeout = "1s"' });
    s.up.script([
      say('first words that must not survive', { chunks: 6, stallAfterChunks: 3 }),
      say('recovered answer'),
    ]);
    const t0 = Date.now();
    const r = await s.run(['-p', '--verbose', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('recovered answer\n');
    expect(r.stderr).toMatch(/\[retry\] stream_incomplete/);
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(chats(s.up)).toHaveLength(2);
  });

  it('an upstream that stalls on both attempts is an error (exit 1), the cut-off text is never printed', async () => {
    const s = await startStack({ policy: 'stream_idle_timeout = "1s"' });
    s.up.script([say('partial words', { chunks: 6, stallAfterChunks: 3 })]); // the last reply repeats
    const r = await s.run(['-p', '--output-format', 'json', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.stdout) as {
      result: string;
      stop_reason: string;
      errors: { type: string; outcome_unknown?: boolean }[];
    };
    expect(doc).toMatchObject({ result: '', stop_reason: 'error' });
    expect(doc.errors.map((e) => e.type)).toEqual(['stream_incomplete']);
    // the relay may have received the request: the person is told, in words and (for a script) in the document
    expect(doc.errors[0]).toMatchObject({ type: 'stream_incomplete', outcome_unknown: true });
    expect(r.stderr).toMatch(/cut off/);
    expect(r.stderr).toMatch(/\(outcome unknown\)/);
    expect(r.stdout).not.toContain('partial');
    expect(chats(s.up)).toHaveLength(2); // exactly one retry
  });

  it('the connection to the relay dies mid-answer on both attempts: exit 1, the error says the outcome is unknown', async () => {
    const s = await startStack();
    const proxy = await startCuttingProxy(s.relay.baseUrl, 900);
    s.up.script([say('a long answer that is cut by the network '.repeat(20), { chunks: 40 })]);
    const r = await s.run(['-p', '--verbose', '--output-format', 'json', 'hi'], {
      cwd: s.workspace(),
      env: { FRAPTO_RELAY_URL: proxy.url, FRAPTO_RELAY_TOKEN: s.relay.token },
    });
    expect(proxy.cuts()).toBe(2);
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.stdout) as {
      result: string;
      errors: { type: string; outcome_unknown?: boolean }[];
    };
    expect(doc.result).toBe('');
    expect(doc.errors.at(-1)).toMatchObject({ type: 'stream_dropped', outcome_unknown: true });
    expect(r.stderr).toMatch(/\[retry\] stream_dropped/);
    expect(r.stderr).toMatch(/\(outcome unknown\)/);
    expect(r.stderr).not.toContain(s.relay.token);
  });

  it('the relay is killed mid-answer: exit 3, no half answer on stdout, and the session resumes cleanly after a restart', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    s.up.script([say('partial words here', { chunks: 6, stallAfterChunks: 3 })]);
    const p = s.spawn(['-p', '--verbose', 'first question'], { cwd });
    await until('the request to reach the upstream', 15_000, () => chats(s.up).length > 0);
    await new Promise((r) => setTimeout(r, 300)); // the first chunks are on their way to the CLI
    await s.relay.kill();
    const r = await p.done;
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/\[retry\] stream_dropped/);
    expect(r.stderr).toMatch(/Could not reach the relay \((ECONNREFUSED|ECONNRESET)\)/);
    // a connection reset after the request went out is "outcome unknown"; one that was refused never sent anything
    expect(/outcome unknown/.test(r.stderr)).toBe(/ECONNRESET/.test(r.stderr));
    expect(r.stderr).not.toContain(s.relay.token);

    // the relay comes back (new token, same port): the interrupted session continues and its history is valid
    await s.relay.restart();
    s.up.script([say('back again')]);
    const again = await s.run(['-p', '--resume', 'latest', 'second question'], { cwd });
    expect(again).toMatchObject({ code: 0, stdout: 'back again\n' });
    const msgs = messagesOf(chats(s.up).at(-1)!);
    expect(msgs.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'first question',
      'second question',
    ]);
    // the answer that never arrived is recorded as missing, not as a half sentence the model could continue from
    expect(JSON.stringify(msgs)).not.toContain('partial words');
  });
});

function relayErrorLike(message: string) {
  return {
    kind: 'http_error',
    status: 400,
    body: { error: { message, type: 'invalid_request_error' } },
  } as const;
}
