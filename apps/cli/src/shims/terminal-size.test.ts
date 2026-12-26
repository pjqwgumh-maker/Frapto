// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import terminalSize from './terminal-size.js';

describe('the terminal-size stand-in', () => {
  const had = {
    columns: Object.getOwnPropertyDescriptor(process.stdout, 'columns'),
    rows: Object.getOwnPropertyDescriptor(process.stdout, 'rows'),
  };
  const set = (columns: number | undefined, rows: number | undefined): void => {
    Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: rows, configurable: true });
  };
  beforeEach(() => set(undefined, undefined));
  afterEach(() => {
    for (const k of ['columns', 'rows'] as const) {
      if (had[k]) Object.defineProperty(process.stdout, k, had[k]);
      else delete (process.stdout as unknown as Record<string, unknown>)[k];
    }
  });

  it('reports the size of stdout and nothing else', () => {
    set(132, 43);
    expect(terminalSize()).toEqual({ columns: 132, rows: 43 });
  });

  it('reports 0 (Ink then uses 80x24) when stdout is not a terminal', () => {
    expect(terminalSize()).toEqual({ columns: 0, rows: 0 });
  });

  it('starts no process and reads no environment variable', () => {
    const code = readFileSync(new URL('./terminal-size.ts', import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    expect(code).not.toMatch(/child_process|execFile|spawn|exec\(|process\.env/);
  });
});
