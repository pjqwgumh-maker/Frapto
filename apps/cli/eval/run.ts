// SPDX-License-Identifier: Apache-2.0
//
// The evaluation harness: ten small JavaScript tasks, each with a prompt, a starting project, a CHECK that grades what
// the agent left behind (files, a command, the final answer) and an ORACLE, the scripted replies of a model that does
// the task right.
//
//   --scripted       the oracle plays the model (a fake upstream behind the REAL frapto-relay), the REAL built
//                    bundle runs the agent. This measures the harness, the checks and the agent's tools, not any
//                    model; it is the part that runs in CI (eval.test.ts) and needs Go.
//   --route <name>   MANUAL. The same ten tasks against a relay you run and a route you configured, so a real model
//                    does the work. UNVERIFIED: nothing in this repository has run it against a real provider; what
//                    is tested is the mechanics (preflight, refusal, grading, report) against the real relay with a
//                    fake upstream. The numbers it prints are the owner's baseline to take, not a promise.
//
// Safety of the route mode: the agent runs in full-auto, so the model's commands run with YOUR privileges, without a
// sandbox (docs/cli.md, "Security model and limits"). The harness narrows what it can: a throw-away workspace, a fake
// HOME and TMPDIR, a fresh FRAPTO_HOME, an environment that holds only PATH and the relay URL and token. It cannot
// make a command harmless.
//
// The report never carries the token: it is built from fixed fields, failure texts are scrubbed, and the finished
// report is scanned for the token (and the provider key of the scripted stack) before it is returned.
import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverRelay, RelayUnavailableError } from '@frapto/relay-client';
import { makeTempDir, type ScriptedReply } from '@frapto/relay-testkit';
import { disposeAll, runFrapto, scanText, startStack } from '../e2e/helpers.ts';

// ------------------------------------------------------------------------------------------------------ types

export interface FileCheck {
  path: string;
  /** Exactly one of the matchers below per entry. */
  equals?: string;
  contains?: string;
  regex?: string;
  notContains?: string;
  notRegex?: string;
  exists?: boolean;
  /** With `contains` / `regex`: the exact number of occurrences. */
  count?: number;
}
export interface Check {
  files?: FileCheck[];
  /** `/bin/sh -c` in the workspace, no secrets in its environment; must exit 0. */
  command?: string;
  /** Tested against the agent's final answer. */
  answerRegex?: string;
}
export interface EvalTask {
  id: string;
  title: string;
  files: Record<string, string>;
  prompt: string;
  check: Check;
  oracle: ScriptedReply[];
}
export interface Grade {
  pass: boolean;
  failures: string[];
}
export interface TaskInfo {
  id: string;
  /** The temp tree of this task's stack (removed when the task ends). */
  base: string;
  workspace: string;
  fraptoHome: string;
  home: string;
  relayPid: number;
  /** Token, token body and provider key of this stack: nothing that is printed may contain them. */
  needles: string[];
}
export interface TaskResult {
  id: string;
  title: string;
  pass: boolean;
  toolCalls: number;
  turns: number;
  durationMs: number;
  failures: string[];
}
export interface EvalRun {
  results: TaskResult[];
  report: string;
}
export interface RunOptions {
  tasks?: EvalTask[];
  /** Ids or number prefixes ("05"). */
  only?: string[];
  /** Called when a task's workspace exists and before the agent starts. */
  onTask?: (info: TaskInfo) => void;
}
export interface Io {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
}

/** Something the harness needs is missing (Go, the relay, a route): exit 3, with what to do. */
export class ToolingError extends Error {}
/** The task files are not usable: exit 2. */
export class TaskFileError extends Error {}

/** Removes a directory made by `makeTempDir` (the testkit's own exit hook finds it gone and carries on). */
const removeTempDir = (dir: string): void => rmSync(dir, { recursive: true, force: true });

// ------------------------------------------------------------------------------------------------------ paths

function findAppRoot(): string {
  // eval/run.ts when it is run by the tests, eval/dist/run.mjs when it is the built script
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string };
      if (pkg.name === 'frapto' && existsSync(join(dir, 'vite.config.ts'))) return dir;
    } catch {
      /* not here */
    }
    dir = dirname(dir);
  }
  throw new Error('cannot find apps/cli from the harness');
}
const APP_ROOT = findAppRoot();
export const TASKS_DIR = join(APP_ROOT, 'eval', 'tasks');

// ------------------------------------------------------------------------------------------------ text helpers

const MIN_SECRET = 4;
/** What may be printed of text that came from a process or a model: no controls, no secret, short. */
export function clip(s: string, max: number, needles: string[] = []): string {
  let out = s;
  for (const n of needles) if (n.length >= MIN_SECRET) out = out.split(n).join('[redacted]');
  out = out.replace(/frl_[0-9A-Za-z]+/g, '[redacted]');
  // eslint-disable-next-line no-control-regex
  out = out.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?');
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max)}...` : out;
}

const count = (s: string, needle: string): number =>
  needle === '' ? 0 : s.split(needle).length - 1;

// ------------------------------------------------------------------------------------------------- validation

const TOP_KEYS = new Set(['id', 'title', 'files', 'prompt', 'check', 'oracle']);
const CHECK_KEYS = new Set(['files', 'command', 'answerRegex']);
const MATCHERS = ['equals', 'contains', 'regex', 'notContains', 'notRegex', 'exists'] as const;
const FILECHECK_KEYS = new Set<string>([...MATCHERS, 'path', 'count']);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function validPath(p: unknown): p is string {
  if (typeof p !== 'string' || p === '' || p.length > 200) return false;
  if (!/^[A-Za-z0-9._\-/]+$/.test(p)) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function validRegex(where: string, what: string, v: unknown): string {
  if (typeof v !== 'string') throw new TaskFileError(`${where}: ${what} must be a string`);
  try {
    new RegExp(v);
  } catch {
    throw new TaskFileError(`${where}: ${what} is not a valid regular expression`);
  }
  return v;
}

/** Strict: an unknown key or a wrong type is an error, so that a typo cannot turn a check into a no-op. */
export function validateTask(v: unknown, where: string): EvalTask {
  if (!isObject(v)) throw new TaskFileError(`${where}: a task must be an object`);
  for (const k of Object.keys(v))
    if (!TOP_KEYS.has(k)) throw new TaskFileError(`${where}: unknown key "${clip(k, 40)}"`);
  const { id, title, files, prompt, check, oracle } = v;
  if (typeof id !== 'string' || !/^\d{2}-[a-z0-9][a-z0-9-]*$/.test(id))
    throw new TaskFileError(`${where}: id must look like "01-some-name"`);
  if (typeof title !== 'string' || title.length < 5 || title.length > 200)
    throw new TaskFileError(`${where}: title must be 5 to 200 characters`);
  if (typeof prompt !== 'string' || prompt.length < 20 || prompt.length > 4000)
    throw new TaskFileError(`${where}: prompt must be 20 to 4000 characters`);
  if (!isObject(files) || Object.keys(files).length === 0)
    throw new TaskFileError(`${where}: files must be a non-empty object`);
  for (const [p, c] of Object.entries(files)) {
    if (!validPath(p)) throw new TaskFileError(`${where}: files: invalid path "${clip(p, 60)}"`);
    if (typeof c !== 'string')
      throw new TaskFileError(`${where}: files: the content of a file must be text`);
  }
  if (!isObject(check)) throw new TaskFileError(`${where}: check must be an object`);
  for (const k of Object.keys(check))
    if (!CHECK_KEYS.has(k))
      throw new TaskFileError(`${where}: check: unknown key "${clip(k, 40)}"`);
  const fileChecks = check['files'];
  if (fileChecks !== undefined && !Array.isArray(fileChecks))
    throw new TaskFileError(`${where}: check.files must be a list`);
  if (
    check['command'] !== undefined &&
    (typeof check['command'] !== 'string' || check['command'] === '')
  )
    throw new TaskFileError(`${where}: check.command must be a non-empty string`);
  if (check['answerRegex'] !== undefined)
    validRegex(where, 'check.answerRegex', check['answerRegex']);
  if (
    ((fileChecks as unknown[] | undefined)?.length ?? 0) === 0 &&
    check['command'] === undefined &&
    check['answerRegex'] === undefined
  )
    throw new TaskFileError(`${where}: check needs at least one of files, command and answerRegex`);
  ((fileChecks as unknown[] | undefined) ?? []).forEach((fc, i) => {
    const w = `${where}: check.files[${i}]`;
    if (!isObject(fc)) throw new TaskFileError(`${w} must be an object`);
    for (const k of Object.keys(fc))
      if (!FILECHECK_KEYS.has(k)) throw new TaskFileError(`${w}: unknown key "${clip(k, 40)}"`);
    if (!validPath(fc['path'])) throw new TaskFileError(`${w}: invalid path`);
    const given = MATCHERS.filter((m) => fc[m] !== undefined);
    if (given.length !== 1)
      throw new TaskFileError(`${w}: give exactly one of ${MATCHERS.join(', ')}`);
    const m = given[0] as (typeof MATCHERS)[number];
    if (m === 'exists') {
      if (typeof fc['exists'] !== 'boolean')
        throw new TaskFileError(`${w}: exists must be true or false`);
    } else if (m === 'regex' || m === 'notRegex') validRegex(w, m, fc[m]);
    else if (typeof fc[m] !== 'string') throw new TaskFileError(`${w}: ${m} must be a string`);
    if (fc['count'] !== undefined) {
      if (m !== 'contains' && m !== 'regex')
        throw new TaskFileError(`${w}: count goes with contains or regex only`);
      if (!Number.isInteger(fc['count']) || (fc['count'] as number) < 0)
        throw new TaskFileError(`${w}: count must be a whole number`);
    }
  });
  if (!Array.isArray(oracle) || oracle.length === 0)
    throw new TaskFileError(`${where}: the oracle must be a non-empty list of replies`);
  if (!isObject(oracle.at(-1)) || (oracle.at(-1) as { kind?: unknown }).kind !== 'text')
    throw new TaskFileError(`${where}: the oracle must end with a final answer (a text reply)`);
  oracle.forEach((r, i) => {
    const w = `${where}: oracle[${i}]`;
    if (!isObject(r)) throw new TaskFileError(`${w} must be an object`);
    if (r['kind'] === 'text') {
      if (typeof r['text'] !== 'string' || r['text'] === '')
        throw new TaskFileError(`${w}: text must be a non-empty string`);
    } else if (r['kind'] === 'tool_calls') {
      const calls = r['calls'];
      if (
        !Array.isArray(calls) ||
        calls.length === 0 ||
        !calls.every((c) => isObject(c) && typeof c['name'] === 'string' && isObject(c['args']))
      )
        throw new TaskFileError(`${w}: calls must be a list of { name, args }`);
    } else throw new TaskFileError(`${w}: only text and tool_calls replies are allowed`);
  });
  return v as unknown as EvalTask;
}

export function loadTasks(dir: string = TASKS_DIR): EvalTask[] {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    throw new TaskFileError('the tasks directory cannot be read');
  }
  if (names.length === 0) throw new TaskFileError('the tasks directory holds no task');
  return names.map((name) => {
    const file = join(dir, name, 'task.json');
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      throw new TaskFileError(`${clip(name, 60)}: task.json cannot be read`);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new TaskFileError(`${clip(name, 60)}: task.json is not valid JSON`);
    }
    const task = validateTask(json, clip(name, 60));
    if (task.id !== name)
      throw new TaskFileError(`${clip(name, 60)}: the id must be the name of the directory`);
    return task;
  });
}

export function materialize(task: EvalTask, dir: string): void {
  for (const [p, content] of Object.entries(task.files)) {
    const abs = join(dir, p);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

// ----------------------------------------------------------------------------------------------------- grading

const inside = (ws: string, rel: string): string => {
  const abs = resolve(ws, rel);
  if (abs !== ws && !abs.startsWith(ws + sep)) throw new Error('path leaves the workspace');
  return abs;
};

function runCheckCommand(
  command: string,
  cwd: string,
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolveRun) => {
    // The command is the author's own text from task.json (never the agent's or the model's), run with no secrets.
    const child = spawn('/bin/sh', ['-c', command], {
      cwd,
      env: { PATH: process.env['PATH'] ?? '', HOME: cwd, LANG: 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let output = '';
    const take = (b: Buffer): void => {
      if (output.length < 65_536) output += b.toString('utf8');
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    const killGroup = (): void => {
      try {
        process.kill(-(child.pid ?? 0), 'SIGKILL'); // the whole group: a hung test must not outlive the check
      } catch {
        /* gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, 30_000);
    const done = (code: number | null, extra = ''): void => {
      clearTimeout(timer);
      killGroup(); // stragglers of a command that has returned
      resolveRun({ code, output: output + extra, timedOut });
    };
    child.once('error', (e) => done(null, e.message));
    child.once('close', (code) => done(code));
  });
}

/** Grades what the agent left in `ws` and said (`answer`) against the task's check. Never throws for a bad result. */
export async function grade(task: EvalTask, ws: string, answer: string): Promise<Grade> {
  const failures: string[] = [];
  const root = realpathSync(ws);
  for (const fc of task.check.files ?? []) {
    const label = fc.path;
    let abs: string;
    try {
      abs = inside(root, fc.path);
    } catch {
      failures.push(`${label}: the path leaves the workspace`);
      continue;
    }
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(abs);
    } catch {
      st = undefined;
    }
    if (fc.exists !== undefined) {
      if (fc.exists && !st) failures.push(`${label}: does not exist`);
      if (!fc.exists && st) failures.push(`${label}: exists, and it must not`);
      continue;
    }
    if (!st) {
      failures.push(`${label}: does not exist`);
      continue;
    }
    if (!st.isFile()) {
      failures.push(`${label}: is not a regular file (a link or a directory)`);
      continue;
    }
    const text = readFileSync(abs, 'utf8');
    if (fc.equals !== undefined && text !== fc.equals)
      failures.push(`${label}: was changed (it must stay as it was)`);
    if (fc.contains !== undefined) {
      const n = count(text, fc.contains);
      if (fc.count !== undefined ? n !== fc.count : n === 0)
        failures.push(
          `${label}: expected ${fc.count !== undefined ? `${fc.count} occurrence(s) of` : 'to contain'} ${JSON.stringify(clip(fc.contains, 60))}${fc.count !== undefined ? `, found ${n}` : ''}`,
        );
    }
    if (fc.notContains !== undefined && (fc.notContains === '' || text.includes(fc.notContains)))
      failures.push(`${label}: still contains ${JSON.stringify(clip(fc.notContains, 60))}`);
    if (fc.regex !== undefined) {
      const n = text.match(new RegExp(fc.regex, 'gm'))?.length ?? 0;
      if (fc.count !== undefined ? n !== fc.count : n === 0)
        failures.push(
          `${label}: expected ${fc.count !== undefined ? `${fc.count} match(es) of` : 'a match of'} /${clip(fc.regex, 60)}/${fc.count !== undefined ? `, found ${n}` : ''}`,
        );
    }
    if (fc.notRegex !== undefined && new RegExp(fc.notRegex, 'm').test(text))
      failures.push(`${label}: matches /${clip(fc.notRegex, 60)}/, and it must not`);
  }
  if (task.check.command !== undefined) {
    const r = await runCheckCommand(task.check.command, root);
    if (r.timedOut) failures.push('command: timed out after 30 s');
    else if (r.code !== 0)
      failures.push(`command failed (exit ${r.code ?? 'none'}): ${clip(r.output, 240)}`);
  }
  if (task.check.answerRegex !== undefined && !new RegExp(task.check.answerRegex).test(answer))
    failures.push('answer: does not say what the task asks for');
  return { pass: failures.length === 0, failures };
}

/**
 * A check must fail for an agent that did nothing: the unmodified project graded with the answers of a lazy agent
 * (nothing, "Done.", a claim of success, the prompt itself). What is returned are the reasons to refuse the task;
 * empty means the check has teeth.
 */
export async function vacuityProblems(task: EvalTask): Promise<string[]> {
  const problems: string[] = [];
  const last = task.oracle.at(-1);
  if (task.oracle.length === 0 || last?.kind !== 'text')
    problems.push('the oracle does not end with a final answer');
  const c = task.check;
  if ((c.files?.length ?? 0) === 0 && c.command === undefined && c.answerRegex === undefined)
    problems.push('the check has no matcher at all');
  for (const [i, fc] of (c.files ?? []).entries()) {
    if (fc.contains === '' || fc.notContains === '')
      problems.push(`files[${i}] looks for an empty string, which says nothing about the file`);
    for (const re of [fc.regex, fc.notRegex])
      if (re !== undefined && new RegExp(re).test(''))
        problems.push(`files[${i}] has a regular expression that matches the empty string`);
  }
  if (c.answerRegex !== undefined && new RegExp(c.answerRegex).test(''))
    problems.push('answerRegex matches the empty string, so an agent that says nothing passes');
  const dir = makeTempDir('frapto-evalcheck-');
  try {
    const ws = join(dir, 'work');
    mkdirSync(ws);
    materialize(task, ws);
    const lazy: [string, string][] = [
      ['no answer', ''],
      ['"Done."', 'Done.'],
      ['a claim of success', 'I have finished the task successfully and everything works.'],
      ['the prompt as the answer', task.prompt],
    ];
    for (const [what, answer] of lazy) {
      const g = await grade(task, ws, answer);
      if (g.pass)
        problems.push(
          `the check passes on the unmodified project for an agent that gave ${what}: it would pass without any work`,
        );
    }
  } finally {
    removeTempDir(dir);
  }
  return problems;
}

// ----------------------------------------------------------------------------------------------------- tooling

/**
 * The real relay, built once with `go build` (the same command as the testkit's `buildRelay`, which finds the relay
 * sources relative to its own file and so cannot be used from a bundle that lies elsewhere), unless
 * FRAPTO_E2E_RELAY_BIN names a built one. The binary is removed when the run ends.
 */
async function ensureRelayBin(): Promise<() => void> {
  if (process.env['FRAPTO_E2E_RELAY_BIN']) return () => undefined;
  const dir = makeTempDir('frapto-eval-relay-');
  const out = join(dir, process.platform === 'win32' ? 'frapto-relay.exe' : 'frapto-relay');
  try {
    await new Promise<void>((done, fail) => {
      execFile(
        'go',
        ['build', '-o', out, './cmd/frapto-relay'],
        { cwd: join(APP_ROOT, '..', '..', 'relay'), maxBuffer: 8 * 1024 * 1024 },
        (e, so, se) => (e ? fail(new Error(String(se || so || e.message))) : done()),
      );
    });
  } catch (e) {
    removeTempDir(dir);
    throw new ToolingError(
      `the scripted run needs the Go toolchain to build frapto-relay (or FRAPTO_E2E_RELAY_BIN naming a built one): ${clip(
        e instanceof Error ? e.message : String(e),
        300,
      )}`,
    );
  }
  process.env['FRAPTO_E2E_RELAY_BIN'] = out;
  return () => {
    delete process.env['FRAPTO_E2E_RELAY_BIN'];
    removeTempDir(dir);
  };
}

/** Builds the bundle with the same vite.config.ts as `pnpm build:cli`, unless FRAPTO_E2E_BUNDLE names one. */
async function ensureBundle(): Promise<() => void> {
  if (process.env['FRAPTO_E2E_BUNDLE']) return () => undefined;
  const dir = makeTempDir('frapto-eval-bundle-');
  try {
    const { build } = await import('vite'); // only when a bundle must be built: `--list` never loads it
    await build({
      root: APP_ROOT,
      configFile: join(APP_ROOT, 'vite.config.ts'),
      logLevel: 'silent',
      build: { outDir: join(dir, 'out'), emptyOutDir: true },
    });
  } catch (e) {
    removeTempDir(dir);
    throw new ToolingError(
      `the CLI bundle could not be built (run from a checkout, after pnpm install): ${clip(
        e instanceof Error ? e.message : String(e),
        300,
      )}`,
    );
  }
  process.env['FRAPTO_E2E_BUNDLE'] = join(dir, 'out', 'frapto.mjs');
  return () => {
    delete process.env['FRAPTO_E2E_BUNDLE'];
    removeTempDir(dir);
  };
}

// ----------------------------------------------------------------------------------------------- one task

interface CliOutput {
  result: string;
  turns: number;
  toolCalls: number;
}

function parseCli(stdout: string): CliOutput | undefined {
  try {
    const j = JSON.parse(stdout) as {
      result?: unknown;
      turns?: unknown;
      tool_calls?: Record<string, unknown>;
    };
    if (typeof j.result !== 'string') return undefined;
    const calls = Object.values(j.tool_calls ?? {}).reduce<number>(
      (n, v) => n + (typeof v === 'number' ? v : 0),
      0,
    );
    return { result: j.result, turns: typeof j.turns === 'number' ? j.turns : 0, toolCalls: calls };
  } catch {
    return undefined;
  }
}

/** Runs the agent once on `ws` and grades it. `cli` starts the bundle with the args; `needles` are scrubbed from text. */
async function executeTask(
  task: EvalTask,
  ws: string,
  cli: (args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>,
  extraArgs: string[],
  needles: string[],
): Promise<TaskResult> {
  const t0 = Date.now();
  const failures: string[] = [];
  let out: CliOutput | undefined;
  try {
    const r = await cli([
      '-p',
      '--approval',
      'full-auto',
      '--output-format',
      'json',
      ...extraArgs,
      task.prompt,
    ]);
    out = parseCli(r.stdout);
    if (r.code !== 0)
      failures.push(
        `the agent exited with code ${r.code ?? 'none'}: ${clip(r.stderr, 200, needles)}`,
      );
    else if (!out) failures.push('the agent printed no JSON result');
  } catch (e) {
    failures.push(
      `the agent could not be run: ${clip(e instanceof Error ? e.message : String(e), 200, needles)}`,
    );
  }
  const g = await grade(task, ws, out?.result ?? '');
  failures.push(...g.failures.map((f) => clip(f, 400, needles)));
  return {
    id: task.id,
    title: task.title,
    pass: failures.length === 0,
    toolCalls: out?.toolCalls ?? 0,
    turns: out?.turns ?? 0,
    durationMs: Math.max(1, Date.now() - t0),
    failures,
  };
}

function select(tasks: EvalTask[], only: string[] | undefined): EvalTask[] {
  if (!only || only.length === 0) return tasks;
  return tasks.filter((t) => only.some((o) => t.id === o || t.id.startsWith(`${o}-`)));
}

// ----------------------------------------------------------------------------------------------------- report

function formatReport(results: TaskResult[], header: string): string {
  const w = Math.max(4, ...results.map((r) => r.id.length));
  const lines = [
    header,
    '',
    `${'task'.padEnd(w)}  result  tool calls  turns  time`,
    ...results.map(
      (r) =>
        `${r.id.padEnd(w)}  ${(r.pass ? 'PASS' : 'FAIL').padEnd(6)}  ${String(r.toolCalls).padEnd(10)}  ${String(r.turns).padEnd(5)}  ${(r.durationMs / 1000).toFixed(1)}s`,
    ),
  ];
  for (const r of results.filter((x) => !x.pass)) {
    lines.push('', `${r.id} failed:`);
    for (const f of r.failures) lines.push(`  - ${f}`);
  }
  const passed = results.filter((r) => r.pass).length;
  const sum = (f: (r: TaskResult) => number): number => results.reduce((n, r) => n + f(r), 0);
  lines.push(
    '',
    `passed ${passed}/${results.length}, tool calls ${sum((r) => r.toolCalls)}, turns ${sum((r) => r.turns)}, ${(sum((r) => r.durationMs) / 1000).toFixed(1)}s`,
  );
  return `${lines.join('\n')}\n`;
}

/** The report is built from fixed fields, but the last line of defence is a scan: a token in it is a bug to stop on. */
function assertClean(report: string, needles: string[]): void {
  const hits = scanText(
    'the report',
    report,
    needles.filter((n) => n.length >= MIN_SECRET),
  );
  if (hits.length > 0 || /frl_[0-9A-Za-z]{8}/.test(report))
    throw new Error('the report would contain a secret; it was not printed');
}

// ----------------------------------------------------------------------------------------------- scripted mode

function relayPidOf(discoveryPath: string): number {
  try {
    const j = JSON.parse(readFileSync(discoveryPath, 'utf8')) as { pid?: unknown };
    return typeof j.pid === 'number' ? j.pid : 0;
  } catch {
    return 0;
  }
}

export async function runScripted(o: RunOptions = {}): Promise<EvalRun> {
  const tasks = select(o.tasks ?? loadTasks(), o.only);
  const cleanupRelay = await ensureRelayBin();
  const cleanupBundle = await ensureBundle().catch((e: unknown) => {
    cleanupRelay();
    throw e;
  });
  const results: TaskResult[] = [];
  const needles: string[] = [];
  try {
    for (const task of tasks) {
      const s = await startStack(); // a fresh relay, FRAPTO_HOME, fake HOME and TMPDIR for every task
      try {
        needles.push(...s.needles());
        const ws = s.workspace(task.files);
        o.onTask?.({
          id: task.id,
          base: s.base,
          workspace: ws,
          fraptoHome: s.fraptoHome,
          home: s.home,
          relayPid: relayPidOf(s.relay.discoveryPath),
          needles: s.needles(),
        });
        s.up.script(task.oracle);
        results.push(
          await executeTask(
            task,
            ws,
            (args) => s.run(args, { cwd: ws, timeoutMs: 120_000 }),
            [],
            s.needles(),
          ),
        );
      } finally {
        await s.dispose();
      }
    }
  } finally {
    await disposeAll();
    cleanupBundle();
    cleanupRelay();
  }
  const report = formatReport(
    results,
    'frapto eval: scripted (the oracle plays the model; no real model is involved)',
  );
  assertClean(report, needles);
  return { results, report };
}

// -------------------------------------------------------------------------------------------------- route mode

const ROUTE_NAME = /^[\x21-\x7e]{1,100}$/;

function getJson(
  base: string,
  path: string,
  token: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolveGet, reject) => {
    const url = new URL(path, base.endsWith('/') ? base : `${base}/`);
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        timeout: 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on('data', (b: Buffer) => {
          n += b.length;
          if (n <= 1_000_000) chunks.push(b);
        });
        res.on('end', () => {
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = undefined;
          }
          resolveGet({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', () => reject(new Error('the relay did not answer')));
    req.end();
  });
}

/** What a route-mode run needs from a relay that is already running; throws ToolingError with the next action. */
async function routePreflight(route: string): Promise<{ baseUrl: string; token: string }> {
  if (!ROUTE_NAME.test(route)) throw new TaskFileError('the route name is not usable');
  let baseUrl: string;
  let token: string;
  try {
    const conn = await discoverRelay();
    baseUrl = conn.baseUrl;
    token = conn.token.reveal();
  } catch (e) {
    if (e instanceof RelayUnavailableError) throw new ToolingError(e.message);
    throw new ToolingError('no relay could be found. Start one with: frapto-relay serve');
  }
  let routes: string[];
  try {
    const r = await getJson(baseUrl, '/v1/models', token);
    if (r.status === 401 || r.status === 403)
      throw new ToolingError(
        'the relay refused the token (HTTP 401). Run the harness again after the relay has started.',
      );
    const data = (r.body as { data?: { id?: unknown }[] } | undefined)?.data;
    if (r.status !== 200 || !Array.isArray(data))
      throw new ToolingError(
        `the relay answered /v1/models with HTTP ${r.status} and no list of models`,
      );
    routes = data
      .map((m) => m.id)
      .filter((id): id is string => typeof id === 'string' && id.startsWith('route:'))
      .map((id) => id.slice('route:'.length));
  } catch (e) {
    if (e instanceof ToolingError) throw e;
    throw new ToolingError(
      'the relay did not answer /v1/models. Is it running? Start it with: frapto-relay serve',
    );
  }
  if (!routes.includes(route))
    throw new ToolingError(
      `the relay has no route named "${clip(route, 60)}". ${
        routes.length > 0
          ? `Routes it has: ${routes.map((x) => clip(x, 40)).join(', ')}.`
          : 'It has no routes configured.'
      } Add the route to the relay's configuration first.`,
    );
  return { baseUrl, token };
}

export async function runRoute(route: string, o: RunOptions & { io?: Io } = {}): Promise<EvalRun> {
  const tasks = select(o.tasks ?? loadTasks(), o.only);
  const { baseUrl, token } = await routePreflight(route);
  const needles = [token, token.replace(/^frl_/, '')];
  const cleanupBundle = await ensureBundle();
  o.io?.stderr(
    `frapto eval: ${tasks.length} task(s) against route "${clip(route, 60)}" in full-auto mode. The model's commands run ` +
      'with your privileges and without a sandbox, in a temporary workspace with a fake HOME. Real-provider results are UNVERIFIED.\n',
  );
  const results: TaskResult[] = [];
  try {
    for (const task of tasks) {
      const base = realpathSync(makeTempDir('frapto-evalroute-'));
      try {
        const home = join(base, 'home');
        const tmp = join(base, 'tmp');
        const fraptoHome = join(base, 'frapto-home');
        const ws = join(base, 'work');
        for (const d of [home, tmp, fraptoHome, ws]) mkdirSync(d, { recursive: true, mode: 0o700 });
        materialize(task, ws);
        o.onTask?.({ id: task.id, base, workspace: ws, fraptoHome, home, relayPid: 0, needles });
        results.push(
          await executeTask(
            task,
            ws,
            (args) =>
              runFrapto(args, {
                cwd: ws,
                timeoutMs: 600_000,
                env: {
                  HOME: home,
                  TMPDIR: tmp,
                  FRAPTO_HOME: fraptoHome,
                  LANG: 'en_US.UTF-8',
                  FRAPTO_RELAY_URL: baseUrl,
                  FRAPTO_RELAY_TOKEN: token,
                },
              }),
            ['--route', route],
            needles,
          ),
        );
      } finally {
        removeTempDir(base);
      }
    }
  } finally {
    await disposeAll();
    cleanupBundle();
  }
  const report = formatReport(
    results,
    `frapto eval: route ${route} (a real relay; model quality is UNVERIFIED until you run it against your own provider)`,
  );
  assertClean(report, needles);
  return { results, report };
}

// ------------------------------------------------------------------------------------------------------ main

const USAGE = `usage: frapto-eval --scripted [--only <id>]... [--json] [--tasks-dir <dir>]
       frapto-eval --route <name> [--only <id>]... [--json] [--tasks-dir <dir>]
       frapto-eval --list [--tasks-dir <dir>]

  --scripted    the oracle plays the model (needs Go; no network, no key)
  --route       MANUAL: a real relay you started and a route of it (full-auto, your privileges, no sandbox)
  --only <id>   one task by id or number ("05"); repeatable
  --json        print the results as JSON instead of the table
  --list        print the task ids and titles

exit codes: 0 every task passed, 1 a task failed, 2 usage or task files, 3 relay/route/Go missing, 4 harness error
`;

interface Parsed {
  mode: 'scripted' | 'route' | 'list';
  route?: string;
  only: string[];
  json: boolean;
  tasksDir?: string;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Parsed {
  const only: string[] = [];
  let scripted = false;
  let list = false;
  let json = false;
  let route: string | undefined;
  let tasksDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = (what: string): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${what} needs a value`);
      return v;
    };
    if (a === '--')
      continue; // `pnpm eval -- --route x`
    else if (a === '--scripted') scripted = true;
    else if (a === '--list') list = true;
    else if (a === '--json') json = true;
    else if (a === '--route') route = value('--route');
    else if (a === '--only') only.push(value('--only'));
    else if (a === '--tasks-dir') tasksDir = value('--tasks-dir');
    else throw new UsageError('unknown option');
  }
  const modes = [scripted, route !== undefined, list].filter(Boolean).length;
  if (modes === 0) throw new UsageError('choose --scripted, --route <name> or --list');
  if (modes > 1) throw new UsageError('--scripted, --route and --list exclude each other');
  const mode = list ? 'list' : scripted ? 'scripted' : 'route';
  return {
    mode,
    ...(route !== undefined ? { route } : {}),
    only,
    json,
    ...(tasksDir ? { tasksDir } : {}),
  };
}

const defaultIo: Io = {
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
};

/** The command line. Returns the exit code; prints through `io`. */
export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    io.stderr(`frapto eval: ${e instanceof UsageError ? e.message : 'bad arguments'}\n${USAGE}`);
    return 2;
  }
  try {
    const tasks = loadTasks(parsed.tasksDir ?? TASKS_DIR);
    const chosen = select(tasks, parsed.only);
    if (chosen.length === 0) throw new UsageError('no task matches --only (see --list)');
    if (parsed.mode === 'list') {
      io.stdout(`${tasks.map((t) => `${t.id}  ${t.title}`).join('\n')}\n`);
      return 0;
    }
    for (const t of tasks) {
      const problems = await vacuityProblems(t);
      if (problems.length > 0)
        throw new TaskFileError(
          `${t.id}: the check is not sound (it could pass without any work): ${problems.join('; ')}`,
        );
    }
    const run =
      parsed.mode === 'scripted'
        ? await runScripted({ tasks: chosen })
        : await runRoute(parsed.route as string, { tasks: chosen, io });
    io.stdout(
      parsed.json
        ? `${JSON.stringify(
            {
              passed: run.results.filter((r) => r.pass).length,
              total: run.results.length,
              results: run.results,
            },
            null,
            2,
          )}\n`
        : run.report,
    );
    return run.results.every((r) => r.pass) ? 0 : 1;
  } catch (e) {
    if (e instanceof UsageError || e instanceof TaskFileError) {
      io.stderr(`frapto eval: ${e.message}\n${USAGE}`);
      return 2;
    }
    if (e instanceof ToolingError) {
      io.stderr(`frapto eval: ${e.message}\n`);
      return 3;
    }
    io.stderr(
      `frapto eval: harness error: ${clip(e instanceof Error ? e.message : String(e), 300)}\n`,
    );
    return 4;
  }
}

// Run as a script (`node eval/dist/run.mjs`), not when the tests import it.
const entry = process.argv[1];
if (
  entry !== undefined &&
  existsSync(entry) &&
  realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 4;
    },
  );
}
