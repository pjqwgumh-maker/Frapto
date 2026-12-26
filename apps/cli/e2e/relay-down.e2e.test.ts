// SPDX-License-Identifier: Apache-2.0
//
// No relay, a dead relay, a relay that is not the relay, a relay whose token changed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { call, chats, disposeAll, findProcesses, say, startStack, until } from './helpers.ts';

afterEach(disposeAll);

describe('when there is no usable relay', () => {
  it('no relay was ever started: exit 3 with the way out, and nothing on stdout', async () => {
    const s = await startStack();
    const emptyHome = join(s.base, 'empty-frapto-home');
    mkdirSync(emptyHome, { mode: 0o700 });
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace(), env: { FRAPTO_HOME: emptyHome } });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('frapto-relay serve');
    expect(r.stderr).not.toContain(s.relay.token);
    expect(chats(s.up)).toHaveLength(0);
  });

  it('a relay that was killed leaves relay.json behind: still exit 3, and no token or relay.json text in the output', async () => {
    const s = await startStack();
    const json = JSON.parse(
      (await import('node:fs')).readFileSync(s.relay.discoveryPath, 'utf8'),
    ) as { base_url: string; token: string };
    await s.relay.kill();
    const r = await s.run(['-p', 'hi'], { cwd: s.workspace() });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('frapto-relay serve');
    for (const out of [r.stdout, r.stderr]) {
      expect(out).not.toContain(json.token);
      expect(out).not.toContain(json.token.replace(/^frl_/, ''));
      expect(out).not.toContain('"base_url"');
    }
  });

  it('FRAPTO_RELAY_URL / FRAPTO_RELAY_TOKEN pointing at a dead port: exit 3, the token is not echoed', async () => {
    const s = await startStack();
    await s.relay.kill();
    const r = await s.run(['-p', 'hi'], {
      cwd: s.workspace(),
      env: { FRAPTO_RELAY_URL: s.relay.baseUrl, FRAPTO_RELAY_TOKEN: s.relay.token },
    });
    expect(r.code).toBe(3);
    expect(r.stderr).not.toContain(s.relay.token);
    expect(r.stderr).not.toContain(s.relay.token.replace(/^frl_/, ''));
  });

  it('something that is not a relay answers on the announced port: refused with exit 3 before any token is sent', async () => {
    const s = await startStack();
    const seen: Record<string, string | string[] | undefined>[] = [];
    const impostor = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"hello":"world"}');
    });
    await new Promise<void>((r) => impostor.listen(0, '127.0.0.1', r));
    try {
      const port = (impostor.address() as { port: number }).port;
      const home = join(s.base, 'impostor-home');
      mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(home, 'run', 'relay.json'),
        JSON.stringify({ base_url: `http://127.0.0.1:${port}`, token: s.relay.token }),
        { mode: 0o600 },
      );
      const r = await s.run(['-p', 'hi'], { cwd: s.workspace(), env: { FRAPTO_HOME: home } });
      expect(r.code).toBe(3);
      expect(r.stdout).toBe('');
      expect(JSON.stringify(seen)).not.toContain(s.relay.token); // the token never went to the impostor
    } finally {
      impostor.close();
    }
  });

  it('a non-loopback http relay URL from the environment is refused without a connection (the token would travel in clear)', async () => {
    const s = await startStack();
    const r = await s.run(['-p', 'hi'], {
      cwd: s.workspace(),
      env: {
        FRAPTO_RELAY_URL: 'http://relay.example.invalid:8080',
        FRAPTO_RELAY_TOKEN: s.relay.token,
      },
    });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).not.toContain(s.relay.token);
  });
});

describe('token rotation', () => {
  it('the token is rotated while a command runs: the next model call gets one 401, discovers again and the run finishes', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    const nap = `3.${Math.floor(Math.random() * 1e6)}`; // a sleep that can be told from every other
    s.up.script([
      call('run_command', { command: `sleep ${nap}; echo slept` }),
      say('finished after the rotation'),
    ]);
    const oldToken = s.relay.token;
    const p = s.spawn(['-p', '--approval', 'full-auto', '--verbose', 'go'], { cwd });
    await until('the command to start', 20_000, () => findProcesses(`sleep\0${nap}`).length > 0);
    await s.relay.rotateToken();
    expect(s.relay.token).not.toBe(oldToken);
    const r = await p.done;
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('finished after the rotation\n');
    expect(chats(s.up)).toHaveLength(2);
    // the relay really rotated, and answered both model calls (status 200) with the token each of them carried
    expect(s.relay.stderr()).toContain('token reloaded');
    expect(s.relay.stderr().match(/INFO chat request_id=\S+ .* status=200/g)).toHaveLength(2);
    // and the order is the point: call 1 answered, THEN the token rotated, THEN call 2 answered - with the old token
    // invalid by then, so the second 200 can only have been earned by discovering the relay again
    const log = s.relay.stderr();
    const ok = [...log.matchAll(/INFO chat request_id=\S+ .* status=200/g)].map((m) => m.index!);
    const reloaded = log.indexOf('token reloaded');
    expect(ok[0]!).toBeLessThan(reloaded);
    expect(reloaded).toBeLessThan(ok[1]!);
    for (const out of [r.stdout, r.stderr]) {
      expect(out).not.toContain(oldToken);
      expect(out).not.toContain(s.relay.token);
    }
  });

  it('a token that came from the environment cannot be refreshed: after a rotation the run fails with the relay refusal and no token', async () => {
    const s = await startStack();
    s.up.script([call('run_command', { command: 'sleep 2; echo slept' }), say('never reached')]);
    const oldToken = s.relay.token;
    const p = s.spawn(['-p', '--approval', 'full-auto', 'go'], {
      cwd: s.workspace(),
      env: { FRAPTO_RELAY_URL: s.relay.baseUrl, FRAPTO_RELAY_TOKEN: oldToken },
    });
    await until('the first model call', 15_000, () => chats(s.up).length > 0);
    await s.relay.rotateToken();
    const r = await p.done;
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/HTTP 401/);
    expect(r.stderr).toMatch(/FRAPTO_RELAY_TOKEN was refused/); // and it says what to do
    expect(chats(s.up)).toHaveLength(1);
    for (const out of [r.stdout, r.stderr]) {
      expect(out).not.toContain(oldToken);
      expect(out).not.toContain(s.relay.token);
    }
  });
});
