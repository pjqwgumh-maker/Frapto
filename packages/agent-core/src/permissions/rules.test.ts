// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MAX_RULES, compileRules, globMatch, parseRules } from './rules.js';

describe('parseRules', () => {
  it('parses allow and deny tables', () => {
    const { rules, problems } = parseRules(
      `
[[allow]]
tool = "run_command"
match = ["npm test", "git diff*"]

[[allow]]
tool = "write_file"
match = ["docs/**"]

[[deny]]
tool = "run_command"
match = ["rm -rf /*"]
`,
      'user',
    );
    expect(problems).toEqual([]);
    expect(rules.allow).toEqual([
      { tool: 'run_command', match: ['npm test', 'git diff*'], source: 'user' },
      { tool: 'write_file', match: ['docs/**'], source: 'user' },
    ]);
    expect(rules.deny).toEqual([{ tool: 'run_command', match: ['rm -rf /*'], source: 'user' }]);
  });

  it('tags rules with the source it was asked for', () => {
    const t = '[[deny]]\ntool = "run_command"\nmatch = ["x"]\n';
    expect(parseRules(t, 'project').rules.deny[0]?.source).toBe('project');
  });

  it('an empty file is fine', () => {
    expect(parseRules('', 'user')).toEqual({ rules: { allow: [], deny: [] }, problems: [] });
  });

  it('rejects unknown keys, empty match and more than 500 rules without echoing values', () => {
    const canary = 'CANARY-VALUE-9f3a';
    const bad = [
      `[[allow]]\ntool = "run_command"\nmatch = ["a"]\n${canary} = 1\n`,
      `[[allow]]\ntool = "run_command"\nmatch = []\n`,
      `[[allow]]\ntool = "run_command"\nmatch = [""]\n`,
      `[[allow]]\ntool = "run_command"\nmatch = ["  "]\n`,
      `[[allow]]\ntool = "run_command"\nmatch = "${canary}"\n`,
      `[[allow]]\ntool = ["${canary}"]\nmatch = ["a"]\n`,
      `[[allow]]\ntool = "${canary} with spaces"\nmatch = ["a"]\n`,
      `[[allow]]\nmatch = ["a"]\n`,
      `[[allow]]\ntool = "run_command"\nmatch = [1]\n`,
      `[[allow]]\ntool = "run_command"\nmatch = ["a\\nb ${canary}"]\n`,
      `${canary} = 1\n`,
      `allow = "${canary}"\n`,
      `[allow]\ntool = "${canary}"\n`,
      `[[allow]]\ntool = "read_file"\nmatch = ["../${canary}"]\n`,
      `[[allow]]\ntool = "read_file"\nmatch = ["/"]\n`,
      `[[allow\n${canary}`,
      `= ${canary}`,
    ];
    for (const toml of bad) {
      const r = parseRules(toml, 'user');
      expect(r.problems.length, toml).toBeGreaterThan(0);
      expect(r.problems.join('\n'), toml).not.toContain(canary);
      expect(r.rules.allow, toml).toEqual([]);
    }
    const many = Array.from(
      { length: MAX_RULES + 5 },
      (_, i) => `[[deny]]\ntool = "run_command"\nmatch = ["c${i}"]\n`,
    ).join('\n');
    const r = parseRules(many, 'user');
    expect(r.rules.deny).toHaveLength(MAX_RULES);
    expect(r.problems.join('\n')).toMatch(/more than 500/);
  });

  it('allow and deny together count towards the 500', () => {
    const t =
      Array.from({ length: 300 }, () => `[[allow]]\ntool = "run_command"\nmatch = ["a"]\n`).join(
        '',
      ) +
      Array.from({ length: 300 }, () => `[[deny]]\ntool = "run_command"\nmatch = ["a"]\n`).join('');
    const r = parseRules(t, 'user');
    expect(r.rules.allow.length + r.rules.deny.length).toBe(MAX_RULES);
    expect(r.problems.length).toBeGreaterThan(0);
  });

  it('keeps the valid entries next to an invalid one and says which entry was wrong', () => {
    const r = parseRules(
      `[[allow]]\ntool = "run_command"\nmatch = ["ok"]\n\n[[allow]]\ntool = "run_command"\nmatch = []\n`,
      'user',
    );
    expect(r.rules.allow).toHaveLength(1);
    expect(r.problems).toEqual([expect.stringContaining('#2')]);
  });

  it('a TOML syntax error is reported with its line only', () => {
    const r = parseRules('[[allow]]\ntool = "run_command\nmatch = ["SECRET-IN-FILE"]\n', 'user');
    expect(r.problems).toEqual([expect.stringMatching(/not valid TOML \(line \d+\)/)]);
    expect(r.problems.join()).not.toContain('SECRET-IN-FILE');
    expect(r.rules).toEqual({ allow: [], deny: [] });
  });

  it('refuses a file over the size limit and a non-string', () => {
    expect(parseRules('#'.repeat(300_000), 'user').problems.length).toBe(1);
    expect(parseRules(undefined as never, 'user').problems.length).toBe(1);
  });

  it('keeps proto-pollution keys inert', () => {
    const r = parseRules('[__proto__]\nx = 1\n[[allow]]\ntool="a"\nmatch=["b"]\n', 'user');
    expect(r.problems.length).toBeGreaterThan(0);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
});

describe('globMatch command vs path semantics', () => {
  it('command: * is any string, "/" and blanks included; everything else is literal', () => {
    expect(globMatch('git diff*', 'git diff', 'command')).toBe(true);
    expect(globMatch('git diff*', 'git diff --stat src/a b', 'command')).toBe(true);
    expect(globMatch('git diff', 'git diff --stat', 'command')).toBe(false);
    expect(globMatch('git diff*', 'git difference', 'command')).toBe(true);
    expect(globMatch('git diff *', 'git diff', 'command')).toBe(false);
    expect(globMatch('curl * | sh', 'curl http://a/b/c | sh', 'command')).toBe(true);
    expect(globMatch('curl * | sh', 'curl http://a | sh -s', 'command')).toBe(false);
    expect(globMatch('rm -rf /*', 'rm -rf /', 'command')).toBe(true);
    expect(globMatch('rm -rf /*', 'rm -rf /home/x/y', 'command')).toBe(true);
    expect(globMatch('a*b*c', 'abc', 'command')).toBe(true);
    expect(globMatch('a*b*c', 'ac', 'command')).toBe(false);
    expect(globMatch('a*b*c', 'acbc', 'command')).toBe(true);
    expect(globMatch('*', '', 'command')).toBe(true);
    expect(globMatch('ab*ba', 'aba', 'command')).toBe(false);
    expect(globMatch('ab*ba', 'abba', 'command')).toBe(true);
  });

  it('command: ? [ ] { } \\ and . stand for themselves, and blanks collapse', () => {
    expect(globMatch('ls ?', 'ls a', 'command')).toBe(false);
    expect(globMatch('ls ?', 'ls ?', 'command')).toBe(true);
    expect(globMatch('ls [ab]', 'ls a', 'command')).toBe(false);
    expect(globMatch('echo {a,b}', 'echo a', 'command')).toBe(false);
    expect(globMatch('a.b', 'axb', 'command')).toBe(false);
    expect(globMatch('git   diff', 'git diff', 'command')).toBe(true);
    expect(globMatch('git diff', 'git   diff', 'command')).toBe(true);
  });

  it('command: matching is not a regex and stays fast on hostile input', () => {
    const t = Date.now();
    expect(globMatch('*a*a*a*a*a*a*a*a*b', 'a'.repeat(100_000), 'command')).toBe(false);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('path: * stays inside one element, ** crosses directories', () => {
    expect(globMatch('src/*.ts', 'src/a.ts', 'path')).toBe(true);
    expect(globMatch('src/*.ts', 'src/x/a.ts', 'path')).toBe(false);
    expect(globMatch('src/**/*.ts', 'src/x/y/a.ts', 'path')).toBe(true);
    expect(globMatch('**', 'a/b/c', 'path')).toBe(true);
    expect(globMatch('docs/**', 'docs/a/b.md', 'path')).toBe(true);
    expect(globMatch('docs/**', 'src/docs/a.md', 'path')).toBe(false);
    expect(globMatch('*.env', 'a/.env', 'path')).toBe(false);
    expect(globMatch('src/{a,b}.ts', 'src/b.ts', 'path')).toBe(true);
  });

  it('path: a pattern that starts with / is for absolute paths only', () => {
    expect(globMatch('/etc/**', '/etc/passwd', 'path')).toBe(true);
    expect(globMatch('/etc/**', 'etc/passwd', 'path')).toBe(false);
    expect(globMatch('etc/**', '/etc/passwd', 'path')).toBe(false);
  });

  it('path: an invalid pattern matches nothing (it is refused at parse time)', () => {
    expect(globMatch('../x', 'x', 'path')).toBe(false);
    expect(() => compileRules([{ tool: 'read_file', match: ['../x'], source: 'user' }])).toThrow();
  });
});

describe('compileRules', () => {
  it('throws on an invalid rule instead of matching nothing', () => {
    expect(() => compileRules([{ tool: 'read_file', match: [], source: 'user' }])).toThrow();
    expect(() => compileRules([{ tool: 'read_file', match: [''], source: 'user' }])).toThrow();
    expect(() => compileRules([{ tool: 'read_file', match: ['/'], source: 'user' }])).toThrow();
  });
});
