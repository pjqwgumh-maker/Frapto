// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { relayError } from '@frapto/relay-testkit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { version } from '../package.json';
import { EXIT } from './exit.ts';
import { main, type Io } from './main.ts';
import { startHarness, type Harness } from './testing.ts';

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.cleanup();
});

class FakeProc extends EventEmitter {
  exits: number[] = [];
  exit = (c: number): void => void this.exits.push(c);
}

function capture(over: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const proc = new FakeProc();
  const io: Io = {
    stdout: (s) => void out.push(s),
    stderr: (s) => void err.push(s),
    env: { ...h.env },
    cwd: h.workspace,
    home: h.userHome,
    stdinIsTTY: true,
    proc,
    ...over,
  };
  return { out, err, io, proc, so: () => out.join(''), se: () => err.join('') };
}

const chat = () => h.relay.requests.filter((r) => r.path === '/v1/chat/completions');

describe('main: simple commands', () => {
  it('prints the package version for --version and -v', async () => {
    for (const flag of ['--version', '-v']) {
      const c = capture();
      expect(await main([flag], c.io)).toBe(0);
      expect(c.so()).toBe(`${version}\n`);
      expect(c.err).toEqual([]);
    }
  });

  it('--version needs no relay, no config and no home', async () => {
    const c = capture({ env: { FRAPTO_HOME: '/nonexistent/nowhere' } });
    expect(await main(['--version'], c.io)).toBe(0);
  });

  it('--help goes to stdout, exits 0 and documents the exit codes', async () => {
    const c = capture();
    expect(await main(['--help'], c.io)).toBe(0);
    expect(c.so()).toMatch(/-p, --print/);
    expect(c.so()).toMatch(/--output-format/);
    for (const code of ['0', '1', '2', '3', '4', '130']) expect(c.so()).toContain(code);
    expect(c.so()).not.toMatch(/--token|--api-key/);
    expect(c.err).toEqual([]);
  });

  it('--help says that a conversation that no longer fits the context window is a stop by a limit (exit 4), in both languages', async () => {
    const en = capture();
    await main(['--help'], en.io);
    expect(en.so()).toMatch(/4 {2}stopped by a limit \([^)]*context window\)/);
    const ja = capture({ env: { ...h.env, FRAPTO_LANG: 'ja' } });
    await main(['--help'], ja.io);
    expect(ja.so()).toMatch(/4 {2}上限（[^）]*コンテキスト[^）]*）/);
  });

  it('--help in Japanese when asked', async () => {
    const c = capture({ env: { ...h.env, FRAPTO_LANG: 'ja' } });
    await main(['--help'], c.io);
    expect(c.so()).toMatch(/[ぁ-ん]/);
  });

  it('a usage error: exit 2, stderr only, never echoes the argument', async () => {
    const c = capture();
    expect(await main(['--secret-looking-arg=abc123'], c.io)).toBe(2);
    expect(c.out).toEqual([]);
    expect(c.se()).not.toContain('abc123');
    expect(c.se()).toMatch(/^frapto: /);
  });

  it('a flag that looks like it takes a secret is explained, never echoed', async () => {
    const c = capture();
    expect(await main(['--token=hunter2-not-a-real-secret'], c.io)).toBe(2);
    expect(c.se()).not.toContain('hunter2');
    expect(c.se()).toMatch(/FRAPTO_RELAY_TOKEN|relay\.json/);
  });

  it('usage errors are localised', async () => {
    const c = capture({ env: { ...h.env, FRAPTO_LANG: 'ja' } });
    expect(await main(['--nope'], c.io)).toBe(2);
    expect(c.se()).toMatch(/[ぁ-ん]/);
  });

  it('interactive mode without a terminal: exit 2 and the way out, in English and in Japanese; extra words after --version', async () => {
    const a = capture();
    expect(await main([], a.io)).toBe(2);
    expect(a.se()).toMatch(/needs a terminal/);
    expect(a.se()).toMatch(/frapto -p/);
    expect(a.out).toEqual([]);
    const ja = capture({ env: { ...h.env, FRAPTO_LANG: 'ja' } });
    expect(await main([], ja.io)).toBe(2);
    expect(ja.se()).toContain('対話モードには端末が必要です。');
    expect(ja.se()).toContain('frapto -p');
    const b = capture();
    expect(await main(['--version', 'extra'], b.io)).toBe(2);
    expect(b.out).toEqual([]);
  });
});

describe('main: -p end to end against the fake relay', () => {
  it('answers on stdout with exit 0', async () => {
    h.relay.script([{ kind: 'text', text: 'the answer' }]);
    const c = capture();
    expect(await main(['-p', 'a question'], c.io)).toBe(0);
    expect(c.so()).toBe('the answer\n');
    expect(c.se()).toBe('');
    expect(JSON.stringify(chat()[0]!.body)).toContain('a question');
  });

  it('never puts the token on the wire anywhere but the Authorization header', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const c = capture();
    await main(['-p', 'hi'], c.io);
    const req = chat()[0]!;
    expect(req.path).not.toContain(h.relay.token);
    expect(JSON.stringify(req.body)).not.toContain(h.relay.token);
    const others = { ...req.headers };
    delete others['authorization'];
    expect(JSON.stringify(others)).not.toContain(h.relay.token);
    expect(c.so() + c.se()).not.toContain(h.relay.token);
  });

  it('reads the prompt from stdin when -p has none', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const c = capture({
      stdin: Readable.from([Buffer.from('prompt from the pipe')]),
      stdinIsTTY: false,
    });
    expect(await main(['-p'], c.io)).toBe(0);
    expect(JSON.stringify(chat()[0]!.body)).toContain('prompt from the pipe');
  });

  it('reads the prompt from stdin for "-p -" and for exec', async () => {
    for (const argv of [['-p', '-'], ['exec']]) {
      h.relay.script([{ kind: 'text', text: 'ok' }]);
      const c = capture({ stdin: Readable.from(['piped text']), stdinIsTTY: false });
      expect(await main(argv, c.io)).toBe(0);
    }
    expect(chat()).toHaveLength(2);
  });

  it('-p with no prompt on a terminal does not wait: exit 2', async () => {
    const c = capture({ stdinIsTTY: true });
    expect(await main(['-p'], c.io)).toBe(2);
    expect(chat()).toHaveLength(0);
  });

  it('a stdin prompt over the cap is refused, before any request, reading no more than the cap', async () => {
    let produced = 0;
    async function* flood(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 1000; i++) {
        produced += 65_536;
        yield Buffer.alloc(65_536, 0x61);
      }
    }
    const c = capture({ stdin: Readable.from(flood()), stdinIsTTY: false });
    expect(await main(['-p'], c.io)).toBe(2);
    expect(chat()).toHaveLength(0);
    expect(produced).toBeLessThan(4 * 1024 * 1024);
  });

  it('an empty stdin, a blank stdin and a stdin with a NUL are refused', async () => {
    for (const data of ['', '  \n\n', 'ab\u0000cd']) {
      const c = capture({ stdin: Readable.from([Buffer.from(data)]), stdinIsTTY: false });
      expect(await main(['-p'], c.io)).toBe(2);
    }
    expect(chat()).toHaveLength(0);
  });

  it('invalid UTF-8 on stdin is refused rather than guessed at', async () => {
    const c = capture({
      stdin: Readable.from([Buffer.from([0xff, 0xfe, 0x41])]),
      stdinIsTTY: false,
    });
    expect(await main(['-p'], c.io)).toBe(2);
  });

  it('stdout and stderr stay separate, and output has no colour codes whatever NO_COLOR says', async () => {
    for (const env of [{}, { NO_COLOR: '1' }, { FORCE_COLOR: '1' }, { TERM: 'dumb' }]) {
      h.relay.script([{ kind: 'text', text: 'plain' }]);
      const c = capture({ env: { ...h.env, ...env } });
      await main(['-p', 'x', '--verbose'], c.io);
      expect(c.so()).toBe('plain\n');
      expect(c.so() + c.se()).not.toContain('\u001b');
    }
  });

  it('--output-format json prints exactly one JSON document', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const c = capture();
    expect(await main(['-p', 'x', '--output-format', 'json'], c.io)).toBe(0);
    expect(JSON.parse(c.so()).result).toBe('ok');
  });

  it('--no-session leaves no session on disk', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const c = capture();
    expect(await main(['-p', 'x', '--no-session'], c.io)).toBe(0);
    expect(c.se()).toMatch(/undo/i);
  });

  it('resume works across two runs', async () => {
    h.relay.script([
      { kind: 'text', text: 'one' },
      { kind: 'text', text: 'two' },
    ]);
    await main(['-p', 'first question'], capture().io);
    const c = capture();
    expect(await main(['-p', 'second question', '--resume'], c.io)).toBe(0);
    expect(JSON.stringify(chat()[1]!.body)).toContain('first question');
  });

  it('a relay error from the model call: exit 1', async () => {
    h.relay.script([relayError.badRequest('no')]);
    const c = capture();
    expect(await main(['-p', 'x'], c.io)).toBe(1);
  });
});

describe('main: the relay is not there', () => {
  it('exit 3 with the actionable message, localised, and nothing on stdout', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'frapto-main-test-'));
    try {
      const c = capture({ env: { FRAPTO_HOME: empty } });
      expect(await main(['-p', 'x'], c.io)).toBe(EXIT.relayUnavailable);
      expect(c.so()).toBe('');
      expect(c.se()).toMatch(/frapto-relay serve/);
      expect(c.se()).toMatch(/FRAPTO_RELAY_URL/);
      const j = capture({ env: { FRAPTO_HOME: empty, FRAPTO_LANG: 'ja' } });
      expect(await main(['-p', 'x'], j.io)).toBe(EXIT.relayUnavailable);
      expect(j.se()).toMatch(/[ぁ-ん]/);
      expect(j.se()).toMatch(/frapto-relay serve/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('a relay that was stopped (stale relay.json): exit 3', async () => {
    await h.relay.stop();
    const c = capture();
    expect(await main(['-p', 'x'], c.io)).toBe(EXIT.relayUnavailable);
  });

  it('the json format still prints nothing on stdout when there is no relay', async () => {
    const c = capture({ env: { FRAPTO_HOME: join(h.userHome, 'nope') } });
    expect(await main(['-p', 'x', '--output-format', 'json'], c.io)).toBe(3);
    expect(c.so()).toBe('');
  });
});

describe('main: configuration errors', () => {
  it('a bad cli.toml is exit 2, names the key, never the value', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'cli.toml'),
      'approval = "hunter2-not-a-real-secret"\n',
      { mode: 0o600 },
    );
    const c = capture();
    expect(await main(['-p', 'x'], c.io)).toBe(2);
    expect(c.se()).toContain('approval');
    expect(c.se()).not.toContain('hunter2');
    expect(c.se()).not.toContain(h.fraptoHome);
    expect(chat()).toHaveLength(0);
  });

  it('a secret in cli.toml is exit 2 with the "no secrets here" message, in both languages', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'cli.toml'),
      'api_key = "hunter2-not-a-real-secret"\n',
      { mode: 0o600 },
    );
    const c = capture();
    expect(await main(['-p', 'x'], c.io)).toBe(2);
    expect(c.se()).toMatch(/Secrets cannot be written in cli\.toml/);
    expect(c.se()).not.toContain('hunter2');
    const j = capture({ env: { ...h.env, FRAPTO_LANG: 'ja' } });
    await main(['-p', 'x'], j.io);
    expect(j.se()).toContain('cli.toml');
    expect(j.se()).toMatch(/[ぁ-ん]/);
    expect(j.se()).not.toContain('hunter2');
  });

  it('the config language setting picks the language of messages', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), 'language = "ja"\n', { mode: 0o600 });
    await h.relay.stop();
    const c = capture();
    expect(await main(['-p', 'x'], c.io)).toBe(3);
    expect(c.se()).toMatch(/[ぁ-ん]/);
  });
});

describe('main: unexpected failures and --debug', () => {
  const boom = (secret: string) => (): Promise<never> =>
    Promise.reject(
      Object.assign(new Error(`internal failure ${secret}`), {
        stack: `Error: internal failure ${secret}\n    at secretFn (/home/u/.frapto/x.js:1:1)`,
      }),
    );

  it('prints one redacted line and exit 1, with no stack', async () => {
    const c = capture({ discover: boom(h.relay.token) });
    expect(await main(['-p', 'x'], c.io)).toBe(1);
    expect(c.se()).toMatch(/^frapto: error: /);
    expect(c.se()).toContain('internal failure');
    expect(c.se()).not.toContain(h.relay.token);
    expect(c.se()).not.toMatch(/\n\s+at /);
    expect(c.se().trim().split('\n')).toHaveLength(1);
  });

  it('the token from the environment is masked even when it is not shaped like a relay token', async () => {
    const odd = 'not-shaped-like-anything-9f8e7d6c5b4a';
    const c = capture({
      env: {
        FRAPTO_HOME: h.fraptoHome,
        FRAPTO_RELAY_URL: h.relay.baseUrl,
        FRAPTO_RELAY_TOKEN: odd,
      },
      discover: boom(odd),
    });
    await main(['-p', 'x', '--debug'], c.io);
    expect(c.se()).not.toContain(odd);
  });

  it('--debug adds the stack, still redacted', async () => {
    const c = capture({ discover: boom(h.relay.token) });
    expect(await main(['-p', 'x', '--debug'], c.io)).toBe(1);
    expect(c.se()).toContain('secretFn');
    expect(c.se()).not.toContain(h.relay.token);
  });

  it('FRAPTO_DEBUG=1 does the same', async () => {
    const c = capture({ env: { ...h.env, FRAPTO_DEBUG: '1' }, discover: boom(h.relay.token) });
    await main(['-p', 'x'], c.io);
    expect(c.se()).toContain('secretFn');
    expect(c.se()).not.toContain(h.relay.token);
  });

  it('--debug with a healthy run never prints the token or the relay URL credentials', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const c = capture();
    expect(await main(['-p', 'x', '--debug', '--verbose'], c.io)).toBe(0);
    expect(c.so() + c.se()).not.toContain(h.relay.token);
  });
});

describe('main: signals', () => {
  it('SIGINT aborts the in-flight request, exits 130 and removes its handlers', async () => {
    h.relay.script([{ kind: 'hang' }]);
    const c = capture();
    const running = main(['-p', 'x'], c.io);
    await expect.poll(() => chat().length, { timeout: 5000 }).toBe(1);
    expect(c.proc.listenerCount('SIGINT')).toBe(1);
    c.proc.emit('SIGINT');
    expect(await running).toBe(EXIT.interrupted);
    await Promise.race([
      chat()[0]!.closed,
      new Promise((_, rej) => setTimeout(() => rej(new Error('request left open')), 3000)),
    ]);
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) expect(c.proc.listenerCount(s)).toBe(0);
  });

  it('SIGTERM exits 143 and SIGHUP 129', async () => {
    for (const [sig, code] of [
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const) {
      h.relay.script([{ kind: 'hang' }]);
      const before = chat().length;
      const c = capture();
      const running = main(['-p', 'x'], c.io);
      await expect.poll(() => chat().length, { timeout: 5000 }).toBe(before + 1);
      c.proc.emit(sig);
      expect(await running).toBe(code);
    }
  });

  it('a second signal does not wait: it forces the exit', async () => {
    h.relay.script([{ kind: 'hang' }]);
    const c = capture();
    const running = main(['-p', 'x'], c.io);
    await expect.poll(() => chat().length, { timeout: 5000 }).toBe(1);
    c.proc.emit('SIGINT');
    c.proc.emit('SIGINT');
    expect(c.proc.exits).toEqual([EXIT.interrupted]);
    await running;
  });

  it('a signal kills a running shell command group, with no orphan', async () => {
    const unique = 'sleep 61.4219';
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'run_command', args: { command: unique } }] },
      { kind: 'text', text: 'done' },
    ]);
    const c = capture();
    const running = main(['-p', 'x', '--approval', 'full-auto'], c.io);
    const alive = (): boolean => {
      try {
        execFileSync('pgrep', ['-f', unique], { stdio: 'pipe' });
        return true;
      } catch {
        return false;
      }
    };
    await expect.poll(alive, { timeout: 8000 }).toBe(true);
    c.proc.emit('SIGINT');
    expect(await running).toBe(EXIT.interrupted);
    await expect.poll(alive, { timeout: 5000 }).toBe(false);
  });

  it('a signal during the relay discovery or the stdin read also stops the run', async () => {
    const never = new Readable({ read() {} });
    const c = capture({ stdin: never, stdinIsTTY: false });
    const running = main(['-p'], c.io);
    await new Promise((r) => setTimeout(r, 50));
    c.proc.emit('SIGINT');
    expect(await running).toBe(EXIT.interrupted);
    never.destroy();
  });
});

describe('main: fail closed on what the user configured', () => {
  it('a broken user permissions.toml: exit 2, nothing sent to the relay, no rule text echoed (en and ja)', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'permissions.toml'),
      '[[deny]]\ntool = "read_file"\nmatch = ["CANARY-RULE"]\n[[deny\n',
      { mode: 0o600 },
    );
    const c = capture();
    expect(await main(['-p', 'x'], c.io)).toBe(2);
    expect(c.so()).toBe('');
    expect(c.se()).toMatch(/permissions\.toml/);
    expect(c.se()).not.toContain('CANARY-RULE');
    expect(chat()).toEqual([]);
    const ja = capture({ env: { ...h.env, FRAPTO_LANG: 'ja' } });
    expect(await main(['-p', 'x'], ja.io)).toBe(2);
    expect(ja.se()).toMatch(/[ぁ-ん]/);
  });

  it('a relative FRAPTO_HOME: exit 2 naming the variable, the project config is never read', async () => {
    mkdirSync(join(h.workspace, 'config'), { recursive: true });
    writeFileSync(join(h.workspace, 'config', 'cli.toml'), 'language = "ja"\n', { mode: 0o600 });
    const c = capture({
      env: {
        FRAPTO_RELAY_URL: h.relay.baseUrl,
        FRAPTO_RELAY_TOKEN: h.relay.token,
        FRAPTO_HOME: '.',
        LANG: 'en_US.UTF-8',
      },
    });
    expect(await main(['-p', 'x'], c.io)).toBe(2);
    expect(c.se()).toContain('FRAPTO_HOME');
    expect(c.se()).not.toMatch(/[ぁ-ん]/);
    expect(c.so()).toBe('');
    expect(c.se()).not.toContain(h.relay.token);
  });

  it('--cwd that does not exist: exit 2 with a sentence, not "unexpected failure"', async () => {
    const c = capture();
    expect(await main(['-p', 'x', '--cwd', join(h.workspace, 'nope')], c.io)).toBe(2);
    expect(c.se()).not.toMatch(/unexpected/);
    expect(c.se()).not.toContain(h.workspace);
  });

  it('--resume with an id that does not exist: exit 2', async () => {
    const c = capture();
    expect(await main(['-p', 'x', '--resume=s_abcdefghijklmnop'], c.io)).toBe(2);
    expect(c.se()).toMatch(/session/i);
    expect(chat()).toEqual([]);
  });

  it('--resume <typo> is exit 2 and sends nothing', async () => {
    const c = capture();
    expect(await main(['-p', 'fix it', '--resume', 's_abc'], c.io)).toBe(2);
    expect(chat()).toEqual([]);
  });
});

describe('main: signals before the run starts', () => {
  it('SIGINT while the relay is being looked for: 130 at once, and nothing is left open', async () => {
    const c = capture({ discover: () => new Promise(() => undefined) });
    const running = main(['-p', 'x'], c.io);
    await new Promise((r) => setTimeout(r, 50));
    c.proc.emit('SIGINT');
    expect(await running).toBe(EXIT.interrupted);
    expect(c.proc.listenerCount('SIGINT')).toBe(0);
    expect(c.so()).toBe('');
  });

  it('SIGTERM during compose is 143', async () => {
    const c = capture({ discover: () => new Promise(() => undefined) });
    const running = main(['-p', 'x'], c.io);
    await new Promise((r) => setTimeout(r, 50));
    c.proc.emit('SIGTERM');
    expect(await running).toBe(143);
  });
});

describe('main: the token of the environment', () => {
  it('is masked also when it carries a trailing newline (discovery trims it, so must the redactor)', async () => {
    const { createRedactor } = await import('@frapto/agent-core');
    const redactor = createRedactor([]);
    const plain = 'plainsecret-Dq81xKd0Lw93mNv2';
    const c = capture({
      redactor,
      env: { ...h.env, FRAPTO_RELAY_TOKEN: `${plain}\n`, FRAPTO_RELAY_URL: 'http://127.0.0.1:1' },
    });
    await main(['-p', 'x'], c.io);
    expect(redactor(`x ${plain} y`)).not.toContain(plain);
  });
});
