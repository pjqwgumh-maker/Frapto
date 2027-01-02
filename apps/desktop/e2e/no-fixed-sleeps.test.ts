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
 */

export interface Finding {
  rule: string;
  line: number;
  text: string;
}

const CLOCK_HOSTS = new Set(['window', 'globalThis', 'self', 'global']);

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
    join(root, 'csp.test.ts'),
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

describe('the test sources', () => {
  const files = testSources();

  it('include the whole e2e suite and the unit tests, so the scan reads something', () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files).toContain('e2e/support/fixtures.ts');
    expect(files).toContain('e2e/tests/stream.spec.ts');
    expect(files).toContain('csp.test.ts');
    expect(files.some((f) => f.startsWith('src/') && f.endsWith('.test.tsx'))).toBe(true);
    expect(files.some((f) => f.startsWith('scripts/') && f.endsWith('.test.mjs'))).toBe(true);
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
