// SPDX-License-Identifier: Apache-2.0
import { createRedactor } from '@frapto/agent-core';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openAuditLog } from './audit.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'frapto-audit-test-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const entry = (over: Record<string, unknown> = {}) =>
  ({
    tool: 'run_command',
    decision: 'ask',
    cause: 'needs approval',
    mode: 'suggest',
    tainted: false,
    ...over,
  }) as never;

describe('audit log', () => {
  it('appends one JSON line per decision, 0600, in a private directory', () => {
    const file = join(dir, 'data', 'audit.log');
    const log = openAuditLog({ file, session: () => 's_x', redact: createRedactor([]) });
    log(entry());
    log(entry({ decision: 'deny', cause: 'protected' }));
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!)).toMatchObject({
      tool: 'run_command',
      decision: 'deny',
      session: 's_x',
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'data')).mode & 0o777).toBe(0o700);
  });

  it('escapes control characters (a line is a line) and redacts secrets that got into a cause', () => {
    const file = join(dir, 'audit.log');
    const log = openAuditLog({
      file,
      session: () => undefined,
      redact: createRedactor(['plainsecret-abcdefgh']),
    });
    log(entry({ cause: 'a\nb\u001b]0;x\u0007 plainsecret-abcdefgh' }));
    const text = readFileSync(file, 'utf8');
    expect(text.trimEnd().split('\n')).toHaveLength(1);
    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('plainsecret-abcdefgh');
  });

  it('is bounded: past the size cap the old file moves aside (one generation) and the log starts again', () => {
    const file = join(dir, 'audit.log');
    const log = openAuditLog({
      file,
      session: () => undefined,
      redact: createRedactor([]),
      maxBytes: 600,
    });
    for (let i = 0; i < 40; i++) log(entry({ cause: 'x'.repeat(30) }));
    expect(statSync(file).size).toBeLessThanOrEqual(600 + 400);
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.2`)).toBe(false);
  });

  it('truncates an absurd cause and refuses to follow a symlink', () => {
    const file = join(dir, 'audit.log');
    const log = openAuditLog({ file, session: () => undefined, redact: createRedactor([]) });
    log(entry({ cause: 'y'.repeat(10_000) }));
    expect(readFileSync(file, 'utf8').length).toBeLessThan(1500);
    const target = join(dir, 'target');
    writeFileSync(target, 'keep');
    const link = join(dir, 'link.log');
    symlinkSync(target, link);
    const log2 = openAuditLog({ file: link, session: () => undefined, redact: createRedactor([]) });
    expect(() => log2(entry())).not.toThrow();
    expect(readFileSync(target, 'utf8')).toBe('keep');
  });

  it('never throws (a full disk, or a place that cannot be a directory, must not stop the agent)', () => {
    writeFileSync(join(dir, 'afile'), 'x');
    const log = openAuditLog({
      file: join(dir, 'afile', 'audit.log'),
      session: () => undefined,
      redact: createRedactor([]),
    });
    expect(() => log(entry())).not.toThrow();
  });
});
