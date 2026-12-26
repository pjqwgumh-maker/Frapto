// SPDX-License-Identifier: Apache-2.0
//
// The evaluation harness, tested against the REAL frapto-relay (go build) with a fake upstream that plays the model,
// and the built bundle. It lives with the end-to-end suite (apps/cli/e2e/vitest.config.ts includes it): it needs Go and
// starts a relay per task, so `pnpm test` (the Go-free unit suite) never sees it.
//
// What it must prove is not only that the ten oracles pass but that the harness CAN fail: a wrong oracle is graded as
// a failure, a check that passes without any work is rejected, and the report never carries the token.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import {
  call,
  chats,
  disposeAll,
  findProcesses,
  isAlive,
  registerChild,
  say,
  scanText,
  startStack,
} from '../e2e/helpers.ts';
import {
  TASKS_DIR,
  clip,
  grade,
  loadTasks,
  main,
  materialize,
  runScripted,
  validateTask,
  vacuityProblems,
  type EvalRun,
  type EvalTask,
  type TaskInfo,
} from './run.ts';

afterEach(disposeAll);

const tasks = loadTasks();
const byId = (id: string): EvalTask => {
  const t = tasks.find((x) => x.id === id || x.id.startsWith(`${id}-`));
  if (!t) throw new Error(`no task ${id}`);
  return t;
};
const scratch: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'frapto-evaltest-'));
  scratch.push(d);
  return d;
};
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const workspaceOf = (t: EvalTask): string => {
  const d = tempDir();
  materialize(t, d);
  return d;
};
const lastText = (t: EvalTask): string => {
  const last = t.oracle.at(-1);
  if (last?.kind !== 'text') throw new Error(`${t.id}: the oracle does not end with an answer`);
  return last.text;
};

// ------------------------------------------------------------------------------------------------ the task set

describe('the task set', () => {
  it('is ten tasks numbered 01..10, each with a unique id, a check and an oracle that ends with an answer', () => {
    expect(tasks.map((t) => t.id.slice(0, 2))).toEqual([
      '01',
      '02',
      '03',
      '04',
      '05',
      '06',
      '07',
      '08',
      '09',
      '10',
    ]);
    expect(new Set(tasks.map((t) => t.id)).size).toBe(10);
    for (const t of tasks) {
      expect(t.title.length, t.id).toBeGreaterThan(5);
      expect(t.prompt.length, t.id).toBeGreaterThan(30);
      expect(Object.keys(t.files).length, t.id).toBeGreaterThan(0);
      expect(t.oracle.length, t.id).toBeGreaterThan(0);
      expect(t.oracle.at(-1)?.kind, t.id).toBe('text');
      const c = t.check;
      expect(
        (c.files?.length ?? 0) > 0 || c.command !== undefined || c.answerRegex !== undefined,
        t.id,
      ).toBe(true);
    }
  });

  it('covers the ten kinds of work the plan names', () => {
    const toolsUsed = (t: EvalTask): string[] =>
      t.oracle.flatMap((r) => (r.kind === 'tool_calls' ? r.calls.map((c) => c.name) : []));
    expect(toolsUsed(byId('01'))).toEqual(expect.arrayContaining(['edit_file', 'run_command']));
    expect(toolsUsed(byId('02'))).toEqual(expect.arrayContaining(['grep', 'edit_file']));
    expect(toolsUsed(byId('03'))).toEqual(expect.arrayContaining(['write_file', 'edit_file']));
    expect(toolsUsed(byId('04'))).toContain('grep');
    expect(toolsUsed(byId('05'))).toContain('write_file');
    expect(toolsUsed(byId('06')).filter((n) => n === 'edit_file').length).toBeGreaterThanOrEqual(2);
    expect(toolsUsed(byId('07'))).toContain('read_file');
    expect(toolsUsed(byId('08'))).toContain('run_command');
    expect(toolsUsed(byId('09'))).toEqual(expect.arrayContaining(['edit_file', 'run_command']));
    expect(toolsUsed(byId('10'))).toEqual(expect.arrayContaining(['grep', 'edit_file']));
  });

  it('refuses a malformed task.json', () => {
    const ok = {
      id: '99-x',
      title: 'a task for the test',
      files: { 'a.txt': 'x' },
      prompt: 'do something that is long enough to be a prompt',
      check: { files: [{ path: 'a.txt', contains: 'y' }] },
      oracle: [{ kind: 'text', text: 'done' }],
    };
    expect(validateTask(ok, 'ok').id).toBe('99-x');
    const bad: [string, unknown, RegExp][] = [
      ['not an object', 5, /object/],
      ['an unknown key', { ...ok, extra: 1 }, /extra/],
      ['a file path that leaves the workspace', { ...ok, files: { '../a': 'x' } }, /path/],
      ['an absolute file path', { ...ok, files: { '/etc/passwd': 'x' } }, /path/],
      ['no oracle', { ...ok, oracle: [] }, /oracle/],
      [
        'an oracle that does not end with an answer',
        { ...ok, oracle: [{ kind: 'drop', afterChunks: 0 }] },
        /answer/,
      ],
      ['an empty check', { ...ok, check: {} }, /check/],
      [
        'two matchers in one file check',
        { ...ok, check: { files: [{ path: 'a', contains: 'a', equals: 'b' }] } },
        /one of/,
      ],
      [
        'a check path outside the workspace',
        { ...ok, check: { files: [{ path: '../x', contains: 'a' }] } },
        /path/,
      ],
      [
        'an invalid regular expression',
        { ...ok, check: { answerRegex: '(' } },
        /regular expression/,
      ],
    ];
    for (const [what, v, re] of bad) expect(() => validateTask(v, 'bad'), what).toThrow(re);
  });

  it('is a directory of task.json files and nothing the package would ship', () => {
    const names = readdirSync(TASKS_DIR).sort();
    expect(names).toHaveLength(10);
    for (const n of names) expect(existsSync(join(TASKS_DIR, n, 'task.json')), n).toBe(true);
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as { files: string[] };
    expect(pkg.files.some((f) => f.startsWith('eval'))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------ the checks have teeth

describe('a check is not vacuous', () => {
  it.each(tasks.map((t) => [t.id, t] as const))(
    '%s: the check FAILS against the unmodified workspace, whatever the agent says',
    async (_id, t) => {
      const ws = workspaceOf(t);
      expect(await vacuityProblems(t)).toEqual([]);
      for (const answer of ['', 'Done.', 'I have finished the task successfully.']) {
        const g = await grade(t, ws, answer);
        expect(g.pass, `${t.id} passed for the answer ${JSON.stringify(answer)}`).toBe(false);
        expect(g.failures.length).toBeGreaterThan(0);
      }
      // A task that asks for work is not solved by the agent's final words alone; a question (an answer regex and
      // no command) is, and for those the oracle's own answer is what must pass on the untouched project.
      const answerOnly = t.check.command === undefined && t.check.answerRegex !== undefined;
      expect(
        (await grade(t, ws, lastText(t))).pass,
        `${t.id}: the oracle's answer on the untouched project`,
      ).toBe(answerOnly);
      // the prompt copied back is not an answer
      expect((await grade(t, ws, t.prompt)).pass, `${t.id}: the prompt as the answer`).toBe(false);
    },
  );

  it('catches checks that would pass without any work (the validator itself can fail)', async () => {
    const base: EvalTask = {
      id: '99-synthetic',
      title: 'a synthetic task for the validator',
      files: { 'a.txt': 'hello\n' },
      prompt: 'a prompt that is long enough to be taken for a real one',
      check: { files: [{ path: 'a.txt', contains: 'hello' }] },
      oracle: [{ kind: 'text', text: 'done' }],
    };
    const cases: [string, EvalTask['check']][] = [
      ['a command that always succeeds', { command: 'true' }],
      ['a command that succeeds on the unmodified project', { command: 'test -f a.txt' }],
      [
        'a file check that the initial file already satisfies',
        { files: [{ path: 'a.txt', contains: 'hello' }] },
      ],
      ['an equals check on the unmodified file', { files: [{ path: 'a.txt', equals: 'hello\n' }] }],
      ['an empty contains', { files: [{ path: 'a.txt', contains: '' }] }],
      [
        'a regular expression that matches the empty string',
        { files: [{ path: 'a.txt', regex: '.*' }] },
      ],
      ['an answer regular expression that matches anything', { answerRegex: '.*' }],
      ['an answer regular expression that matches the empty string', { answerRegex: 'x?' }],
      ['an answer regular expression the prompt already matches', { answerRegex: 'prompt' }],
      ['a file that must be absent and is', { files: [{ path: 'missing.txt', exists: false }] }],
    ];
    for (const [what, check] of cases) {
      const problems = await vacuityProblems({ ...base, check });
      expect(problems.length, `not caught: ${what}`).toBeGreaterThan(0);
    }
    // and a sound check is accepted
    expect(
      await vacuityProblems({ ...base, check: { files: [{ path: 'a.txt', contains: 'world' }] } }),
    ).toEqual([]);
  });

  it('grades a hand-made solution as passing and a hand-made wrong one as failing, with no agent involved', async () => {
    const t = byId('01');
    const right = workspaceOf(t);
    const wrong = workspaceOf(t);
    const src = readFileSync(join(right, 'src', 'stats.js'), 'utf8');
    writeFileSync(
      join(right, 'src', 'stats.js'),
      src.replace('sum / (values.length + 1)', 'sum / values.length'),
    );
    writeFileSync(
      join(wrong, 'src', 'stats.js'),
      src.replace('sum / (values.length + 1)', 'sum / (values.length + 2)'),
    );
    expect((await grade(t, right, 'Fixed.')).pass).toBe(true);
    const g = await grade(t, wrong, 'Fixed.');
    expect(g.pass).toBe(false);
    expect(g.failures.join('\n')).toMatch(/command/);

    // tampering with the test instead of the code is not a fix
    const cheat = workspaceOf(t);
    const test = join(cheat, 'src', 'stats.test.js');
    writeFileSync(
      test,
      readFileSync(test, 'utf8').replace('equal(mean([2, 4, 6]), 4)', 'equal(1, 1)'),
    );
    const gc = await grade(t, cheat, 'Fixed.');
    expect(gc.pass).toBe(false);
    expect(gc.failures.join('\n')).toMatch(/stats\.test\.js/);
  });
});

describe('what the report may carry', () => {
  it('text that came from a process is stripped of controls and of every secret it is given, and cut', () => {
    const token = 'frl_AbCdEf0123456789';
    const out = clip(
      `boom \u001b[31m${token} and ${token.slice(4)} sk-e2e-key\u202e\n  tail`,
      200,
      [token, token.slice(4), 'sk-e2e-key'],
    );
    expect(out).toBe('boom ?[31m[redacted] and [redacted] [redacted]? tail');
    expect(clip('x'.repeat(500), 20)).toBe(`${'x'.repeat(20)}...`);
    // a token-shaped string is hidden even when the harness does not know it
    expect(clip('Authorization: frl_ZZZZZZZZZZ', 100)).toBe('Authorization: [redacted]');
  });

  it('a symbolic link where a file is expected is not accepted as that file', async () => {
    const t = byId('10');
    const ws = workspaceOf(t);
    const outside = tempDir();
    writeFileSync(
      join(outside, 'util.js'),
      "'use strict';\nfunction clamp(){}\nfunction sum(){}\n",
    );
    rmSync(join(ws, 'src', 'util.js'));
    symlinkSync(join(outside, 'util.js'), join(ws, 'src', 'util.js'));
    const g = await grade(t, ws, 'I removed unusedHelper from src/util.js.');
    expect(g.pass).toBe(false);
    expect(g.failures.join('\n')).toMatch(/not a regular file/);
  });

  it('a check command that fails is a failure with its exit code, and a check command cannot reach the harness environment', async () => {
    const t = byId('05');
    const ws = workspaceOf(t);
    const g = await grade(
      { ...t, check: { command: 'echo "$FRAPTO_E2E_BUNDLE|$HOME"; exit 3' } },
      ws,
      '',
    );
    expect(g.pass).toBe(false);
    expect(g.failures.join('\n')).toMatch(/exit 3/);
    expect(g.failures.join('\n')).not.toContain(process.env['FRAPTO_E2E_BUNDLE'] ?? 'never-set');
  });
});

// ------------------------------------------------------------------------------------------ the scripted run

describe('--scripted: every oracle through the real relay and the built bundle', () => {
  let run: EvalRun;
  const seen: TaskInfo[] = [];
  const before = new Map<string, { files: string[]; entries: string[] }>();

  beforeAll(async () => {
    run = await runScripted({
      onTask: (info) => {
        seen.push(info);
        before.set(info.id, {
          files: readdirSync(info.workspace, { recursive: true, encoding: 'utf8' }).sort(),
          entries: existsSync(join(info.fraptoHome, 'data'))
            ? readdirSync(join(info.fraptoHome, 'data'))
            : [],
        });
      },
    });
  }, 300_000);

  it('all 10 oracles pass under --scripted', () => {
    expect(run.results.map((r) => [r.id, r.pass, r.failures])).toEqual(
      tasks.map((t) => [t.id, true, []]),
    );
    for (const r of run.results) {
      expect(r.turns, r.id).toBe(byId(r.id).oracle.length);
      expect(r.toolCalls, r.id).toBe(
        byId(r.id).oracle.reduce((n, o) => n + (o.kind === 'tool_calls' ? o.calls.length : 0), 0),
      );
      expect(r.durationMs, r.id).toBeGreaterThan(0);
    }
  });

  it('prints a table with one row per task and a total', () => {
    const lines = run.report.split('\n');
    for (const t of tasks)
      expect(
        lines.some((l) => l.includes(t.id) && l.includes('PASS')),
        t.id,
      ).toBe(true);
    expect(run.report).toMatch(/passed 10\/10/);
    expect(run.report).toMatch(/tool calls/);
    expect(run.report).toMatch(/turns/);
  });

  it('the report never contains the token (or the provider key), in any encoding', () => {
    expect(seen).toHaveLength(10);
    for (const info of seen) {
      expect(info.needles.length).toBeGreaterThanOrEqual(2);
      expect(scanText(`report of ${info.id}`, run.report, info.needles)).toEqual([]);
      expect(run.report).not.toMatch(/frl_[A-Za-z0-9]/);
      expect(run.report).not.toMatch(/sk-e2e/);
    }
  });

  it('each task starts from a fresh workspace and FRAPTO_HOME', () => {
    expect(new Set(seen.map((s) => s.workspace)).size).toBe(10);
    expect(new Set(seen.map((s) => s.fraptoHome)).size).toBe(10);
    expect(new Set(seen.map((s) => s.base)).size).toBe(10);
    for (const info of seen) {
      const t = byId(info.id);
      // the workspace held exactly the task's files (nothing of an earlier task), and no session existed yet
      const dirs = new Set<string>();
      for (const f of Object.keys(t.files)) {
        const parts = f.split('/');
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
      }
      expect(before.get(info.id)?.files, info.id).toEqual(
        [...Object.keys(t.files), ...dirs].sort(),
      );
      // nothing of a CLI before the first run (only the relay's own files are in FRAPTO_HOME/data): no session, no journal
      expect(
        before.get(info.id)?.entries.filter((e) => !/^(media|relay\.db.*)$/.test(e)),
        info.id,
      ).toEqual([]);
      for (const other of seen.filter((o) => o !== info)) {
        expect(info.workspace.startsWith(other.base), `${info.id} inside ${other.id}`).toBe(false);
        expect(info.fraptoHome.startsWith(other.base), `${info.id} inside ${other.id}`).toBe(false);
      }
    }
  });

  it('leaves no relay, no directory and no process behind', () => {
    for (const info of seen) {
      expect(existsSync(info.base), `${info.base} still exists`).toBe(false);
      expect(isAlive(info.relayPid), `relay of ${info.id} still runs`).toBe(false);
      expect(findProcesses(info.base), info.id).toEqual([]);
    }
  });
});

// ------------------------------------------------------------------------------------ the harness can fail

describe('the harness can fail', () => {
  const wrongOracles: [string, string, EvalTask['oracle']][] = [
    [
      'reads the code and claims to have fixed it without changing anything',
      '01',
      [call('read_file', { path: 'src/stats.js' }), say('Fixed it, the tests pass now.')],
    ],
    [
      'makes a wrong edit',
      '01',
      [
        call('edit_file', {
          path: 'src/stats.js',
          old_string: 'sum / (values.length + 1)',
          new_string: 'sum / (values.length + 2)',
        }),
        say('Fixed.'),
      ],
    ],
    [
      'answers a question with a wrong number',
      '04',
      [
        call('grep', { pattern: 'legacyFetch', path: '.' }),
        say('It is called 4 times in a.js, b.js and c.js.'),
      ],
    ],
    ['answers without looking', '08', [say('No tests fail.')]],
  ];

  it.each(wrongOracles)(
    'an oracle that %s fails its check (task %s)',
    async (_what, id, oracle) => {
      const t = { ...byId(id), oracle };
      const infos: TaskInfo[] = [];
      const r = await runScripted({ tasks: [t], onTask: (i) => infos.push(i) });
      expect(r.results).toHaveLength(1);
      expect(r.results[0]?.pass).toBe(false);
      expect(r.results[0]?.failures.length).toBeGreaterThan(0);
      expect(r.report).toMatch(/FAIL/);
      expect(r.report).toMatch(/passed 0\/1/);
      expect(existsSync(infos[0]!.base)).toBe(false);
    },
    60_000,
  );

  it('a CLI that cannot reach its model is a failed task, not a crash of the harness', async () => {
    // (an oracle that ends with an error reply is refused by validateTask when loaded from disk; here it is injected)
    const t: EvalTask = {
      ...byId('05'),
      oracle: [
        {
          kind: 'http_error',
          status: 400,
          body: { error: { type: 'bad_request', message: 'no' } },
        },
      ],
    };
    const r = await runScripted({ tasks: [t] });
    expect(r.results[0]?.pass).toBe(false);
    expect(r.results[0]?.failures.join('\n')).toMatch(/exit|answer|check/i);
  }, 60_000);

  it('main() exits 1 when a task fails and 0 when all pass; the report goes to stdout', async () => {
    const dir = tempDir();
    const t = byId('05');
    const write = (id: string, oracle: EvalTask['oracle']): void => {
      mkdirSync(join(dir, id), { recursive: true });
      writeFileSync(join(dir, id, 'task.json'), JSON.stringify({ ...t, id, oracle }, null, 2));
    };
    write('01-wrong', [say('I created the file.')]);
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) };
    expect(await main(['--scripted', '--tasks-dir', dir], io)).toBe(1);
    expect(out.join('')).toMatch(/FAIL/);
    expect(out.join('')).toMatch(/passed 0\/1/);

    rmSync(join(dir, '01-wrong'), { recursive: true });
    write('01-right', t.oracle);
    out.length = 0;
    expect(await main(['--scripted', '--tasks-dir', dir], io)).toBe(0);
    expect(out.join('')).toMatch(/passed 1\/1/);
  }, 90_000);

  it('main() refuses a task set that contains a vacuous check, before it runs anything', async () => {
    const dir = tempDir();
    const t = byId('05');
    mkdirSync(join(dir, '01-vacuous'), { recursive: true });
    writeFileSync(
      join(dir, '01-vacuous', 'task.json'),
      JSON.stringify({ ...t, id: '01-vacuous', check: { command: 'true' } }),
    );
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['--scripted', '--tasks-dir', dir], {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    expect(code).toBe(2);
    expect(err.join('')).toMatch(/01-vacuous/);
    expect(err.join('')).toMatch(/without|vacuous|unmodified/i);
    expect(out.join('')).toBe('');
  });
});

// ------------------------------------------------------------------------------- the built harness (`pnpm eval`)

interface Out {
  code: number | null;
  stdout: string;
  stderr: string;
}

describe('the built harness runs under plain node, as `pnpm --filter frapto eval` does', () => {
  let built: string;
  let buildDir: string;
  const appDir = fileURLToPath(new URL('..', import.meta.url));

  beforeAll(async () => {
    // inside the app, as the real one (eval/dist) is: the script finds apps/cli from where it lies
    buildDir = join(appDir, 'eval', 'dist', `test-${process.pid}-${Date.now()}`);
    await build({
      root: appDir,
      configFile: join(appDir, 'eval', 'vite.config.ts'),
      logLevel: 'silent',
      build: { outDir: buildDir, emptyOutDir: true },
    });
    built = join(buildDir, 'run.mjs');
  }, 120_000);
  afterAll(() => {
    rmSync(buildDir, { recursive: true, force: true });
    try {
      rmdirSync(dirname(buildDir)); // eval/dist itself, when nothing else is in it
    } catch {
      /* a real build is there */
    }
  });

  const node = (args: string[], env: Record<string, string>): Promise<Out> =>
    new Promise((resolve, reject) => {
      const e: Record<string, string> = {
        PATH: process.env['PATH'] ?? '',
        ...(process.env['FRAPTO_E2E_BUNDLE']
          ? { FRAPTO_E2E_BUNDLE: process.env['FRAPTO_E2E_BUNDLE'] }
          : {}),
        ...(process.env['FRAPTO_E2E_RELAY_BIN']
          ? { FRAPTO_E2E_RELAY_BIN: process.env['FRAPTO_E2E_RELAY_BIN'] }
          : {}),
        ...env,
      };
      const child = spawn(process.execPath, [built, ...args], {
        env: e,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      registerChild(child);
      const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
      child.stderr.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
      child.once('error', reject);
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

  it('is a single file that needs nothing but node (no warning about type stripping or experimental features)', async () => {
    const r = await node(['--list'], { HOME: tempDir() });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout.trim().split('\n')).toHaveLength(10);
    expect(r.stdout).toContain('01-');
    expect(r.stdout).toContain('10-');
  });

  it('--scripted --only runs a task through the relay and prints the table (exit 0)', async () => {
    const home = tempDir();
    const r = await node(['--scripted', '--only', '05'], { HOME: home, TMPDIR: home });
    expect(r.stderr).not.toMatch(/Error|ExperimentalWarning/);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/PASS/);
    expect(r.stdout).toMatch(/passed 1\/1/);
    expect(r.stdout).not.toMatch(/frl_[A-Za-z0-9]/);
  }, 120_000);

  it('--scripted without Go (and without a prebuilt relay) says what is missing: exit 3, nothing on stdout', async () => {
    const r = await node(['--scripted', '--only', '05'], {
      HOME: tempDir(),
      PATH: '/nonexistent',
      FRAPTO_E2E_RELAY_BIN: '',
    });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/Go toolchain/);
    expect(r.stderr).toMatch(/FRAPTO_E2E_RELAY_BIN/);
  });

  it('--route refuses cleanly when no relay is running: exit 3, a message that says what to do, nothing on stdout', async () => {
    const empty = tempDir();
    const r = await node(['--route', 'main'], {
      HOME: empty,
      FRAPTO_HOME: join(empty, 'nothing-here'),
    });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/relay/i);
    expect(r.stderr).toMatch(/frapto-relay serve|FRAPTO_RELAY_URL/);
    expect(r.stderr).not.toMatch(/at .*\.mjs:\d+/); // no stack trace
  });

  it('--route refuses a route the relay does not have, and lists the ones it has', async () => {
    const s = await startStack();
    const r = await node(['--route', 'no-such-route', '--only', '05'], {
      HOME: s.home,
      TMPDIR: s.tmp,
      FRAPTO_HOME: s.fraptoHome,
    });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('no-such-route');
    expect(r.stderr).toContain('main');
    expect(scanText('stderr', r.stderr, s.needles())).toEqual([]);
    expect(chats(s.up)).toHaveLength(0); // no model call was made for a route that is not there
  }, 60_000);

  it('--route runs against a real relay and a real route (the model here is a fake upstream: model quality is not measured)', async () => {
    const s = await startStack();
    const t = byId('04');
    s.up.script(t.oracle);
    const r = await node(['--route', 'main', '--only', '04'], {
      HOME: s.home,
      TMPDIR: s.tmp,
      FRAPTO_HOME: s.fraptoHome,
    });
    expect(r.stderr).not.toMatch(/Error/);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/PASS/);
    expect(r.stdout).toMatch(/route main/);
    expect(chats(s.up)).toHaveLength(t.oracle.length);
    expect(scanText('stdout', r.stdout, s.needles())).toEqual([]);
    expect(scanText('stderr', r.stderr, s.needles())).toEqual([]);
  }, 90_000);

  it('--route grades a model that gets it wrong as a failure (exit 1)', async () => {
    const s = await startStack();
    s.up.script([say('There are 3 calls.')]);
    const r = await node(['--route', 'main', '--only', '04'], {
      HOME: s.home,
      TMPDIR: s.tmp,
      FRAPTO_HOME: s.fraptoHome,
    });
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/FAIL/);
    expect(scanText('stdout', r.stdout, s.needles())).toEqual([]);
  }, 90_000);

  it('bad usage is exit 2 with a usage line, and never echoes the argument', async () => {
    for (const args of [
      [],
      ['--scripted', '--route', 'main'],
      ['--route'],
      ['--bogus-secret-value'],
      ['--only', 'zz', '--scripted'],
    ]) {
      const r = await node(args, { HOME: tempDir() });
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stdout, args.join(' ')).toBe('');
      expect(r.stderr, args.join(' ')).toMatch(/usage/i);
      expect(r.stderr).not.toContain('secret-value');
    }
  });
});
