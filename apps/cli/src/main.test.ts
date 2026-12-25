// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { version } from '../package.json';
import { main } from './main.ts';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) },
  };
}

describe('main', () => {
  it('prints the package version for --version and exits 0', () => {
    const c = capture();
    expect(main(['--version'], c.io)).toBe(0);
    expect(c.out.join('')).toBe(`${version}\n`);
    expect(c.err).toEqual([]);
  });

  it('accepts -v as a short form', () => {
    const c = capture();
    expect(main(['-v'], c.io)).toBe(0);
    expect(c.out.join('')).toBe(`${version}\n`);
  });

  it('exits 2 with a message on stderr for anything else, without echoing the arguments', () => {
    const c = capture();
    expect(main(['--secret-looking-arg=abc123'], c.io)).toBe(2);
    expect(c.out).toEqual([]);
    expect(c.err.join('')).not.toContain('abc123');
  });

  it('rejects empty argv and extra arguments after --version', () => {
    const a = capture();
    expect(main([], a.io)).toBe(2);
    const b = capture();
    expect(main(['--version', 'extra'], b.io)).toBe(2);
    expect(b.out).toEqual([]);
  });
});
