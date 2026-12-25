// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { instructionsTrustKey, loadInstructions } from './instructions.js';
import { createRedactor } from './redact.js';

const posix = process.platform !== 'win32';
let base: string;
let root: string;
let cfg: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-instr-')));
  root = join(base, 'repo');
  cfg = join(base, 'config');
  mkdirSync(root);
  mkdirSync(cfg);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
const put = (dir: string, name: string, text: string | Buffer): void =>
  writeFileSync(join(dir, name), text);

describe('loadInstructions', () => {
  it('reads user then project FRAPTO.md then AGENTS.md, in that order', async () => {
    put(cfg, 'FRAPTO.md', 'USER RULES');
    put(root, 'FRAPTO.md', 'PROJECT RULES');
    put(root, 'AGENTS.md', 'AGENTS RULES');
    const r = await loadInstructions({ root, configDir: cfg });
    expect(r.sources).toEqual(['user:FRAPTO.md', 'project:FRAPTO.md', 'project:AGENTS.md']);
    const i = ['USER RULES', 'PROJECT RULES', 'AGENTS RULES'].map((s) => r.text.indexOf(s));
    expect(i.every((x) => x >= 0)).toBe(true);
    expect(i).toEqual([...i].sort((x, y) => x - y));
    expect(r.truncated).toBe(false);
    expect(r.skipped).toEqual([]);
  });

  it('nothing to read is an empty result, not an error', async () => {
    expect(await loadInstructions({ root, configDir: join(base, 'missing') })).toMatchObject({
      text: '',
      sources: [],
      truncated: false,
    });
  });

  it('does not read files outside the project root (no walking up), and reports no absolute paths', async () => {
    put(base, 'FRAPTO.md', 'PARENT');
    put(base, 'AGENTS.md', 'PARENT AGENTS');
    mkdirSync(join(root, 'sub'));
    put(join(root, 'sub'), 'AGENTS.md', 'SUB');
    const r = await loadInstructions({ root: join(root, 'sub'), configDir: cfg });
    expect(r.text).toContain('SUB');
    expect(r.text).not.toContain('PARENT');
    expect(r.sources.join(' ')).not.toContain(base);
  });

  it('caps each file at 32 KiB and says so (without cutting a character in half)', async () => {
    put(root, 'FRAPTO.md', 'あ'.repeat(20_000)); // 60,000 bytes
    put(root, 'AGENTS.md', 'x'.repeat(100_000));
    const r = await loadInstructions({ root, configDir: cfg });
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThan(2 * 32 * 1024 + 2000);
    expect(r.text).not.toContain('\ufffd');
    expect((r.text.match(/あ/g) ?? []).length).toBeLessThanOrEqual(Math.floor((32 * 1024) / 3));
    expect((r.text.match(/x/g) ?? []).length).toBe(32 * 1024);
    expect(r.text).toMatch(/truncated/);
  });

  it.skipIf(!posix)('a huge file is not read whole', async () => {
    put(root, 'AGENTS.md', 'head\n');
    truncateSync(join(root, 'AGENTS.md'), 300 * 1024 * 1024); // sparse, NUL after the first bytes
    const t0 = Date.now();
    const r = await loadInstructions({ root, configDir: cfg });
    expect(Date.now() - t0).toBeLessThan(2000);
    // it is binary (NUL bytes) within the first 32 KiB: skipped with a note
    expect(r.text).toBe('');
    expect(r.skipped.join(' ')).toMatch(/AGENTS\.md/);
  });

  it('strips control characters other than newline and tab, escape sequences and bidi/zero-width characters', async () => {
    put(
      root,
      'FRAPTO.md',
      'a\u0007b\u0000c\u001b[31mred\u001b[0m\td\r\ne\rf\u001b]0;title\u0007g\u202eh\u200bi\u2028j\u0085k\u007fl\u{e0041}m\n',
    );
    const r = await loadInstructions({ root, configDir: cfg });
    // a NUL makes it binary: try again without it
    expect(r.text).toBe('');
    put(
      root,
      'FRAPTO.md',
      'a\u0007bc\u001b[31mred\u001b[0m\td\r\ne\rf\u001b]0;title\u0007g\u202eh\u200bi\u2028j\u0085k\u007fl\u{e0041}m\n',
    );
    const r2 = await loadInstructions({ root, configDir: cfg });
    expect(r2.text).toContain('abcred\td\ne\nfghijklm');
    expect(r2.text).not.toMatch(
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e\u200b\u2028\u{e0041}]/u,
    );
  });

  it('a file with invalid UTF-8 is decoded with replacement characters, not rejected', async () => {
    put(
      root,
      'AGENTS.md',
      Buffer.concat([Buffer.from('ok '), Buffer.from([0xc3, 0x28]), Buffer.from(' end')]),
    );
    const r = await loadInstructions({ root, configDir: cfg });
    expect(r.text).toContain('ok');
    expect(r.text).toContain('end');
  });

  it.skipIf(!posix)(
    'a symlinked FRAPTO.md pointing outside is not read (nor one pointing inside)',
    async () => {
      const outside = join(base, 'outside.md');
      writeFileSync(outside, 'OUTSIDE SECRET INSTRUCTIONS');
      symlinkSync(outside, join(root, 'FRAPTO.md'));
      put(root, 'real.md', 'INSIDE');
      symlinkSync(join(root, 'real.md'), join(root, 'AGENTS.md'));
      const r = await loadInstructions({ root, configDir: cfg });
      expect(r.text).toBe('');
      expect(r.skipped.join(' ')).toMatch(/symbolic link/);
      expect(r.skipped).toHaveLength(2);
    },
  );

  it.skipIf(!posix)('a symlinked user-level file is not read either', async () => {
    const outside = join(base, 'outside.md');
    writeFileSync(outside, 'DOTFILES');
    symlinkSync(outside, join(cfg, 'FRAPTO.md'));
    const r = await loadInstructions({ root, configDir: cfg });
    expect(r.text).toBe('');
  });

  it.skipIf(!posix)(
    'a named pipe or a directory called AGENTS.md is skipped and nothing hangs',
    async () => {
      execFileSync('mkfifo', [join(root, 'AGENTS.md')]);
      mkdirSync(join(root, 'FRAPTO.md'));
      const r = await loadInstructions({ root, configDir: cfg });
      expect(r.text).toBe('');
      expect(r.skipped).toHaveLength(2);
    },
    10_000,
  );

  it('applies the redactor and a secret in the file never reaches the text', async () => {
    put(root, 'AGENTS.md', 'use token SUPERSECRETVALUE-1234 please');
    const r = await loadInstructions({
      root,
      configDir: cfg,
      redact: createRedactor(['SUPERSECRETVALUE-1234']),
    });
    expect(r.text).not.toContain('SUPERSECRETVALUE');
    expect(r.text).toContain('[redacted]');
  });

  it('an empty or blank file adds nothing', async () => {
    put(root, 'AGENTS.md', ' \n\t\n');
    put(root, 'FRAPTO.md', '');
    const r = await loadInstructions({ root, configDir: cfg });
    expect(r).toMatchObject({ text: '', sources: [] });
  });
});

describe('project trust gate', () => {
  it('without a gate the project files are loaded (the plan interface); with a gate that says no they are not, the user file still is', async () => {
    put(cfg, 'FRAPTO.md', 'USER');
    put(root, 'AGENTS.md', 'PROJECT');
    const open = await loadInstructions({ root, configDir: cfg });
    expect(open.text).toContain('PROJECT');
    for (const gate of [
      () => false,
      () => Promise.reject(new Error('boom')),
      () => 'yes' as unknown as boolean,
    ]) {
      const r = await loadInstructions({ root, configDir: cfg, projectTrust: gate });
      expect(r.text).toContain('USER');
      expect(r.text).not.toContain('PROJECT');
      expect(r.sources).toEqual(['user:FRAPTO.md']);
      expect(r.skipped.join(' ')).toMatch(/not trusted/);
    }
  });

  it('the gate sees a digest that changes with the content and is not asked when there is nothing to trust', async () => {
    const seen: string[] = [];
    await loadInstructions({
      root,
      configDir: cfg,
      projectTrust: (d) => (seen.push(d.sha256), true),
    });
    expect(seen).toEqual([]);
    put(root, 'AGENTS.md', 'one');
    await loadInstructions({
      root,
      configDir: cfg,
      projectTrust: (d) => (seen.push(d.sha256), true),
    });
    put(root, 'AGENTS.md', 'two');
    const r = await loadInstructions({
      root,
      configDir: cfg,
      projectTrust: (d) => (seen.push(d.sha256), true),
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(seen[0]).not.toBe(seen[1]);
    expect(r.projectDigest).toBe(seen[1]);
  });

  it('the trust key is per project and distinct from the permissions-file key', () => {
    expect(instructionsTrustKey('/a')).not.toBe('/a');
    expect(instructionsTrustKey('/a')).not.toBe(instructionsTrustKey('/b'));
  });
});
