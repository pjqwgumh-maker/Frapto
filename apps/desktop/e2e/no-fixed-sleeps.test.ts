// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * A test that waits for a time is a test that is slow where it could be quick and wrong where the machine is
 * slow. Tests here wait for what they expect (an element, a text, a request, a promise that settles), never for
 * a number of milliseconds, and they do not read the clock to decide whether something is right.
 *
 * The scan reads the sources of every test and every helper the tests use with the TypeScript parser, so a
 * word in a comment or a string does not count and a renamed import does not hide a sleep. It refuses:
 *   - `waitForTimeout`, `setTimeout`, `setInterval`, `setImmediate` (called, passed on or aliased),
 *     `timers/promises` (`setTimeout(ms)` from it is a sleep), `Atomics.wait`, and a call to `sleep(...)`/`delay(...)`;
 *   - `waitForLoadState('networkidle')` (it waits for a quiet period of 500 ms);
 *   - `Date.now()`, `performance.now()`, `new Date()` with no argument (a test that reads the clock: fix it with
 *     `page.clock`, or count events instead);
 *   - `AbortSignal.timeout(...)` (a deadline) except the ones named in ALLOWED below, each with a reason.
 * `test.setTimeout(...)` (the budget of a Playwright test) is not a wait and passes.
 *
 * Also refused, because they are how the list above is gone around: the same names by bracket access
 * (`globalThis['setTimeout']`, `Date['now']`), any bracket access on a clock or timer host that is not a string
 * literal, a timer name taken out by destructuring (`const { setTimeout: w } = globalThis`), an alias of `Date`,
 * `performance`, `Atomics` or `AbortSignal` (`const D = Date`), a namespace or any import of `timers` /
 * `node:timers`, `requestAnimationFrame` / `requestIdleCallback` (a frame is a pause), `eval` and `Function`
 * (code from a string is not read), a string that contains a timer call (a `waitForFunction('... setTimeout(')`),
 * `waitForLoadState` with an argument that is not a literal `load` / `domcontentloaded`, a non-literal
 * `waitUntil`, `process.hrtime` / `process.uptime`, and `Date()` called without `new`.
 *
 * WHAT A STATIC SCAN CANNOT DO, and this one does not claim to: follow a value through a variable or a function
 * that is not a plain alias (`const k = 'set' + 'Timeout'; globalThis[k]` is caught only because the access is
 * not a literal; `Reflect.get(globalThis, k)`, `import(variable)`, a timer hidden in another package, a
 * microtask loop (`queueMicrotask`, a promise chain that spins) and a CPU loop that reads no clock are not).
 * It is a lint that keeps the natural spellings out, not a proof that no test waits for a time. The sources
 * outside `apps/desktop/src`, `e2e`, `scripts` and `src-tauri/*.test.mjs` that the e2e runs (the relay testkit,
 * the relay itself) are NOT scanned; see the note at `EXTERNAL` below.
 */

export interface Finding {
  rule: string;
  line: number;
  text: string;
}

const CLOCK_HOSTS = new Set(['window', 'globalThis', 'self', 'global']);
/** Objects whose members read the clock or set a deadline. */
const CLOCK_OBJECTS = new Set(['Date', 'performance', 'Atomics', 'AbortSignal']);
const CLOCK_MEMBERS = new Set(['now', 'wait', 'timeout', 'hrtime', 'uptime']);
const TIMER_WORDS =
  /\b(setTimeout|setInterval|setImmediate|requestAnimationFrame|requestIdleCallback)\s*\(/;

/** The scan of one source text. Pure: `name` only picks the parser's mode (.mjs/.js as JavaScript). */
export function scanSource(name: string, text: string): Finding[] {
  const kind = /\.(mjs|js|cjs)$/.test(name)
    ? ts.ScriptKind.JS
    : /\.tsx$/.test(name)
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind);
  const out: Finding[] = [];
  const add = (rule: string, n: ts.Node) => {
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    out.push({ rule, line, text: n.getText(sf).split('\n')[0]!.slice(0, 80) });
  };
  const TIMERS = new Set(['setTimeout', 'setInterval', 'setImmediate']);
  const BUDGET_HOSTS = new Set(['test', 'vi', 'page', 'browser', 'context', 'expect']);
  const TIMER_NAMES_EXTRA = new Set(['waitForTimeout']);

  const visit = (n: ts.Node): void => {
    // A name that is a wait, wherever it stands as a value or a call: `setTimeout(r, 5)`, `const w = setTimeout`.
    if (ts.isIdentifier(n)) {
      const parent = n.parent;
      const isMemberName = ts.isPropertyAccessExpression(parent) && parent.name === n;
      const isDeclaredKey =
        (ts.isPropertyAssignment(parent) && parent.name === n) ||
        (ts.isBindingElement(parent) && parent.propertyName === n) ||
        ((ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === n);
      const isImportName = ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent);
      if (n.text === 'waitForTimeout' && !isDeclaredKey) add('waitForTimeout', n);
      else if (TIMERS.has(n.text)) {
        if (isMemberName) {
          const host = (parent as ts.PropertyAccessExpression).expression;
          // `window.setTimeout`, `globalThis.setTimeout`: the same sleep. `test.setTimeout`, `vi.setTimeout`,
          // `page.setTimeout`: a budget or a library's own call, not a sleep.
          if (ts.isIdentifier(host) && CLOCK_HOSTS.has(host.text)) add(n.text, n);
        } else if (!isDeclaredKey && !isImportName) add(n.text, n);
        else if (isImportName) add(n.text, n);
      } else if (
        (n.text === 'sleep' || n.text === 'delay') &&
        ts.isCallExpression(parent) &&
        parent.expression === n
      )
        add(`${n.text}()`, n);
    }
    if (ts.isStringLiteralLike(n)) {
      if (n.text === 'networkidle') add('networkidle', n);
      if (n.text === 'timers/promises' || n.text === 'node:timers/promises')
        add('timers/promises', n);
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const { expression: host, name } = n.expression;
      const h = ts.isIdentifier(host) ? host.text : '';
      if (h === 'Date' && name.text === 'now') add('Date.now()', n);
      else if (h === 'performance' && name.text === 'now') add('performance.now()', n);
      else if (h === 'Atomics' && name.text === 'wait') add('Atomics.wait', n);
      else if (h === 'AbortSignal' && name.text === 'timeout') add('AbortSignal.timeout', n);
    }
    // `Date.now` handed on without being called (`now: Date.now`) reads the clock just the same.
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'Date' &&
      n.name.text === 'now' &&
      !(ts.isCallExpression(n.parent) && n.parent.expression === n)
    )
      add('Date.now', n);
    if (
      ts.isNewExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'Date' &&
      (n.arguments?.length ?? 0) === 0
    )
      add('new Date()', n);
    // Bracket access: `globalThis['setTimeout']`, `Date['now']`; and a non-literal key on a host (`globalThis[k]`).
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression)) {
      const host = n.expression.text;
      const arg = n.argumentExpression;
      const lit = ts.isStringLiteralLike(arg) ? arg.text : undefined;
      const hostIsClock = CLOCK_HOSTS.has(host) || CLOCK_OBJECTS.has(host) || host === 'process';
      if (lit !== undefined) {
        if (TIMERS.has(lit) && !BUDGET_HOSTS.has(host)) add(lit, n);
        else if (lit === 'waitForTimeout') add('waitForTimeout', n);
        else if (CLOCK_OBJECTS.has(host) && CLOCK_MEMBERS.has(lit)) add(`${host}['${lit}']`, n);
        else if (host === 'process' && (lit === 'hrtime' || lit === 'uptime'))
          add(`process.${lit}`, n);
        else if (TIMER_NAMES_EXTRA.has(lit)) add(lit, n);
      } else if (hostIsClock) add(`${host}[non-literal]`, n);
    }
    // A timer name taken out of an object: `const { setTimeout: w } = globalThis`.
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName ?? n.name;
      const k = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : '';
      if (TIMERS.has(k) || TIMER_NAMES_EXTRA.has(k)) add(`${k} (destructured)`, n);
      if (CLOCK_MEMBERS.has(k) && ts.isVariableDeclaration(n.parent.parent)) {
        const init = n.parent.parent.initializer;
        if (init && ts.isIdentifier(init) && CLOCK_OBJECTS.has(init.text))
          add(`${init.text}.${k} (destructured)`, n);
      }
    }
    // An alias of a clock object: `const D = Date; D.now()`.
    if (ts.isVariableDeclaration(n) && n.initializer) {
      const init = ts.isAsExpression(n.initializer) ? n.initializer.expression : n.initializer;
      if (ts.isIdentifier(init) && CLOCK_OBJECTS.has(init.text) && ts.isIdentifier(n.name))
        add(`alias of ${init.text}`, n);
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(n.right) &&
      CLOCK_OBJECTS.has(n.right.text)
    )
      add(`alias of ${n.right.text}`, n);
    // `Date()` without `new` is the clock as text; `eval` and `Function` run code that is not read here.
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const f = n.expression.text;
      if (f === 'Date') add('Date()', n);
      else if (f === 'eval') add('eval', n);
      else if (f === 'Function') add('Function()', n);
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Function')
      add('new Function', n);
    // `waitForLoadState(x)` with anything but a literal that does not wait for quiet; `waitUntil: x` likewise.
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'waitForLoadState' &&
      n.arguments.length > 0
    ) {
      const a = n.arguments[0]!;
      if (!(ts.isStringLiteralLike(a) && ['load', 'domcontentloaded'].includes(a.text)))
        if (!(ts.isStringLiteralLike(a) && a.text === 'networkidle'))
          add('waitForLoadState(non-literal)', n);
    }
    if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === 'waitUntil') {
      const v = n.initializer;
      if (!ts.isStringLiteralLike(v)) add('waitUntil (non-literal)', n);
    }
    // Timers and frames as words of code inside a string or a template (`waitForFunction('... setTimeout(...')`).
    if (
      (ts.isStringLiteralLike(n) ||
        ts.isTemplateExpression(n) ||
        ts.isTemplateHead(n) ||
        ts.isTemplateMiddle(n) ||
        ts.isTemplateTail(n)) &&
      TIMER_WORDS.test(ts.isTemplateExpression(n) ? n.getText(sf) : n.text)
    )
      add('a timer in a string', n);
    // Modules that hold timers.
    if (ts.isStringLiteralLike(n) && /^(node:)?(timers|vm)$/.test(n.text))
      add(`import of ${n.text}`, n);
    // `process.hrtime()` and `process.uptime()` read the clock.
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'process' &&
      (n.name.text === 'hrtime' || n.name.text === 'uptime')
    )
      add(`process.${n.name.text}`, n);
    // A frame is a pause.
    if (
      ts.isIdentifier(n) &&
      (n.text === 'requestAnimationFrame' || n.text === 'requestIdleCallback') &&
      !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)
    )
      add(n.text, n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// What is scanned

const root = join(import.meta.dirname, '..'); // apps/desktop

function walk(dir: string, keep: (rel: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__shots__' || name === 'scratch') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, keep, out);
    else if (keep(relative(root, p).split(sep).join('/'))) out.push(p);
  }
  return out;
}

/**
 * EXTERNAL: what the e2e runs but this scan does not read. `packages/relay-testkit` (the fake upstream, the
 * relay launcher) has 40 timer or clock uses of its own, on purpose (it makes a provider stall, polls for a
 * relay to come up); they are that package's and are not part of a test's own waiting, but a test can be made
 * to sleep through them (`stallAfterChunks`, `hang`), and nothing here would say so. `src-tauri/target`, the
 * relay binary and the browser are not read either. `node_modules` is not.
 */
const THIS = 'e2e/no-fixed-sleeps.test.ts';
const SOURCE = /\.(ts|tsx|mjs)$/;
/** Every source that runs in a test: the e2e suite and its support, the unit tests and their helpers, the script tests. */
export function testSources(): string[] {
  const files = [
    ...walk(join(root, 'e2e'), (r) => SOURCE.test(r)),
    ...walk(
      join(root, 'src'),
      (r) => /\.test\.(ts|tsx)$/.test(r) || /^src\/test\//.test(r) || /\/testkit\.tsx?$/.test(r),
    ),
    ...walk(join(root, 'scripts'), (r) => /\.test\.mjs$/.test(r)),
    ...walk(join(root, 'src-tauri'), (r) => /^src-tauri\/[^/]+\.test\.mjs$/.test(r)),
    join(root, 'csp.test.ts'),
    join(root, 'playwright.config.ts'),
    join(root, 'vitest.config.ts'),
  ];
  return files
    .map((f) => relative(root, f).split(sep).join('/'))
    .filter((f) => f !== THIS) // its samples of a sleep are what the scan is tried on
    .sort();
}

/**
 * Deadlines that stay, by file, with how many and why. Each is a race against a promise that may never settle,
 * not a pause: the code goes on at once when the promise does.
 */
const ALLOWED: Record<string, { rule: string; count: number; why: string }> = {
  'e2e/support/secrets.ts': {
    rule: 'AbortSignal.timeout',
    count: 1,
    why: 'a page call that never answers must not use the whole test budget; it is a fallback after a deadline',
  },
  'e2e/support/shell.ts': {
    rule: 'AbortSignal.timeout',
    count: 1,
    why: 'the health probe of a relay.json left by a killed relay must fail, as it does in the Rust command',
  },
};

describe('the scan itself', () => {
  const rules = (src: string, name = 'x.ts') => scanSource(name, src).map((f) => f.rule);

  it('finds each sleep there is, however it is spelled', () => {
    expect(rules('await page.waitForTimeout(100);')).toEqual(['waitForTimeout']);
    expect(rules('await new Promise((r) => setTimeout(r, 5));')).toEqual(['setTimeout']);
    expect(rules('const w = setTimeout; w(f, 1);')).toEqual(['setTimeout']);
    expect(rules('window.setTimeout(f, 1); globalThis.setInterval(f, 1);')).toEqual([
      'setTimeout',
      'setInterval',
    ]);
    expect(rules('setInterval(f, 10); setImmediate(f);')).toEqual(['setInterval', 'setImmediate']);
    expect(rules("import { setTimeout as sleepFor } from 'node:timers/promises';")).toEqual([
      'setTimeout',
      'timers/promises',
    ]);
    expect(rules('await sleep(10); await delay(10);')).toEqual(['sleep()', 'delay()']);
    expect(rules('Atomics.wait(a, 0, 0, 5);')).toEqual(['Atomics.wait']);
    expect(rules("await page.waitForLoadState('networkidle');")).toEqual(['networkidle']);
    expect(rules('await p.goto(u, { waitUntil: "networkidle" });')).toEqual(['networkidle']);
    expect(rules('AbortSignal.timeout(5);')).toEqual(['AbortSignal.timeout']);
  });

  it('finds the clock read as a way to judge', () => {
    expect(rules('const t = Date.now();')).toEqual(['Date.now()']);
    expect(rules('const n = { now: Date.now };')).toEqual(['Date.now']);
    expect(rules('performance.now();')).toEqual(['performance.now()']);
    expect(rules('const d = new Date();')).toEqual(['new Date()']);
  });

  it('finds them in script tests (mjs) and in tsx', () => {
    expect(rules('await new Promise((r) => setTimeout(r, 5));', 'a.test.mjs')).toEqual([
      'setTimeout',
    ]);
    expect(rules('const x = <b onClick={() => setTimeout(f, 1)} />;', 'a.test.tsx')).toEqual([
      'setTimeout',
    ]);
  });

  it('leaves alone what waits for something, and the words in comments and strings', () => {
    expect(
      rules(`
        // waitForTimeout and setTimeout are refused here
        const s = 'waitForTimeout(100)';
        test.setTimeout(60_000);
        await expect(page.getByText('x')).toBeVisible();
        await expect.poll(() => n).toBe(2);
        await vi.waitFor(() => expect(f).toHaveBeenCalled());
        vi.useFakeTimers(); vi.advanceTimersByTime(1000);
        const fixed = new Date(1_700_000_000_000);
        await page.clock.setFixedTime(fixed);
        const o = { setTimeout: 1 };
      `),
    ).toEqual([]);
  });

  it('reports the line', () => {
    expect(scanSource('x.ts', '\n\nawait page.waitForTimeout(1);')[0]?.line).toBe(3);
  });
});

describe('the scan against the ways round it', () => {
  const fires = (src: string, name = 'x.ts') => scanSource(name, src).length > 0;

  // Every one of these was written by the reviewer of Tasks 17-20 as a way to wait or read the clock that the
  // first version of the scan did not see. Each must now be a finding.
  const BYPASSES: Record<string, string> = {
    'bracket access on globalThis': "await globalThis['setTimeout'](f, 5);",
    'bracket access on window': "window['setInterval'](f, 5);",
    'bracket access on self': "self['setInterval'](f, 5);",
    'bracket access on global': "global['setImmediate'](f);",
    'bracket access on an alias of a value': "const g: any = thing; g['setTimeout'](f, 1);",
    'destructured and renamed': 'const { setTimeout: w } = globalThis; w(f, 1);',
    'destructured with its own name': 'const { setTimeout } = globalThis; setTimeout(f, 1);',
    'namespace import of node:timers': "import * as t from 'node:timers'; t.setTimeout(f, 1);",
    'named import of timers': "import { setTimeout as w } from 'timers'; w(f, 1);",
    'require of timers': "const t = require('timers'); t.setTimeout(f, 1);",
    'dynamic import of node:timers': "const t = await import('node:timers');",
    'timer inside a waitForFunction string':
      "await page.waitForFunction('new Promise((r) => setTimeout(r, 50))');",
    'timer inside a template': 'await page.evaluate(`new Promise((r) => setTimeout(r, ${ms}))`);',
    'double requestAnimationFrame in evaluate':
      'await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));',
    requestIdleCallback: 'await page.evaluate(() => new Promise((r) => requestIdleCallback(r)));',
    'Date alias': 'const D = Date; const t = D.now();',
    'Date bracket': "const t = Date['now']();",
    'Date destructured': 'const { now } = Date; now();',
    'Date called as a function': 'const s = Date();',
    'performance alias': 'const p = performance; p.now();',
    'performance bracket': "performance['now']();",
    eval: "eval('setTimeout(f, 1)');",
    'new Function': "new Function('return Date.now()')();",
    'Function call': "Function('return 1')();",
    'Atomics bracket': "Atomics['wait'](a, 0, 0, 5);",
    'AbortSignal alias': 'const A = AbortSignal; A.timeout(5);',
    'AbortSignal bracket': "AbortSignal['timeout'](5);",
    'AbortSignal destructured': 'const { timeout } = AbortSignal; timeout(5);',
    'waitForLoadState with a variable': 'await page.waitForLoadState(state);',
    'waitUntil with a variable': 'await page.goto(u, { waitUntil: mode });',
    'dynamic key on globalThis': 'await globalThis[name](f, 5);',
    'dynamic key on Date': 'Date[m]();',
    'process.hrtime': 'const t = process.hrtime();',
    'process.uptime': 'const t = process.uptime();',
    'bracket waitForTimeout': "await page['waitForTimeout'](5);",
  };
  for (const [name, src] of Object.entries(BYPASSES))
    it(`refuses: ${name}`, () => expect(fires(src), src).toBe(true));

  it('has a case for every spelling the reviewer listed (27 or more)', () => {
    expect(Object.keys(BYPASSES).length).toBeGreaterThanOrEqual(27);
  });

  it('still lets through what is not a wait', () => {
    expect(
      scanSource(
        'x.ts',
        `
        test.setTimeout(60_000); test['setTimeout'](1);
        await page.waitForLoadState('load'); await page.waitForLoadState('domcontentloaded');
        await p.goto(u, { waitUntil: 'commit' });
        const when = new Date(0); const later = new Date(when.getTime() + 1);
        if (x instanceof Date) {}
        const s = 'the timer is set in the setTimeout docs';
        const note = \`a \${x} with no call\`;
      `,
      ),
    ).toEqual([]);
  });

  // What the scan does NOT see. Written down as tests so that nobody reads "passes" as "proved": if one of
  // these ever starts to fire, the scan got better and the entry moves to BYPASSES.
  const KNOWN_GAPS: Record<string, string> = {
    'a microtask loop that spins':
      'const spin = async () => { for (let i = 0; i < 1e9; i++) await null; };',
    'Reflect.get on a host': "const f = Reflect.get(globalThis, 'set' + 'Timeout'); f(g, 1);",
    'an alias of globalThis': 'const g = globalThis; g.setTimeout(f, 1);',
    'a variable module name': 'const t = await import(name);',
    'a busy loop that reads no clock': 'for (let i = 0; i < 1e10; i++) {}',
  };
  for (const [name, src] of Object.entries(KNOWN_GAPS))
    it(`does not see, and says so: ${name}`, () => expect(fires(src), src).toBe(false));
});

describe('the test sources', () => {
  const files = testSources();

  it('include the whole e2e suite and the unit tests, so the scan reads something', () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files).toContain('e2e/support/fixtures.ts');
    expect(files).toContain('e2e/tests/stream.spec.ts');
    expect(files).toContain('csp.test.ts');
    expect(files.some((f) => f.startsWith('src/') && f.endsWith('.test.tsx'))).toBe(true);
    expect(files.some((f) => f.startsWith('scripts/') && f.endsWith('.test.mjs'))).toBe(true);
    expect(files).toContain('src-tauri/capabilities.test.mjs');
    expect(files).toContain('playwright.config.ts');
    expect(files).toContain('vitest.config.ts');
  });

  it('e2e sources contain no waitForTimeout and no setTimeout-based sleep', () => {
    const found: string[] = [];
    const used = new Map<string, number>();
    for (const f of files) {
      for (const x of scanSource(f, readFileSync(join(root, f), 'utf8'))) {
        const ok = ALLOWED[f];
        if (ok && ok.rule === x.rule) {
          used.set(f, (used.get(f) ?? 0) + 1);
          if ((used.get(f) ?? 0) <= ok.count) continue;
        }
        found.push(`${f}:${x.line}: ${x.rule}: ${x.text}`);
      }
    }
    expect(found).toEqual([]);
    // An allowance that is no longer needed is removed, so the list does not grow into an excuse.
    for (const [f, a] of Object.entries(ALLOWED))
      expect(used.get(f), `${f}: ${a.why}`).toBe(a.count);
  });
});
