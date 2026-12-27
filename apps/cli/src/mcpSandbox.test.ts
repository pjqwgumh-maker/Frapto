// SPDX-License-Identifier: Apache-2.0
//
// What a sandboxed MCP server may not see. Its private directory lives INSIDE Frapto's data directory, so the data
// directory as a whole cannot be a protected root (the profile would be refused, or the server's own directory
// hidden): everything in it EXCEPT the way down to the server's directory is. This is pure file-system reading.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { protectedRootsFor } from './mcpSandbox.ts';

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-mcpsbx-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const lay = (): { config: string; data: string; run: string; project: string } => {
  const d = {
    config: join(base, 'fh', 'config'),
    data: join(base, 'fh', 'data'),
    run: join(base, 'fh', 'run'),
    project: join(base, 'project'),
  };
  for (const p of Object.values(d)) mkdirSync(p, { recursive: true });
  return d;
};
const list = (p: string): string[] => readdirSync(p);

describe('protectedRootsFor', () => {
  it('a server whose directory is inside the data directory: everything else in data is protected, data itself is not', () => {
    const d = lay();
    for (const n of ['sessions', 'trust']) mkdirSync(join(d.data, n));
    writeFileSync(join(d.data, 'audit.log'), 'x');
    for (const n of ['fs', 'other', 'third'])
      mkdirSync(join(d.data, 'mcp', n), { recursive: true });
    const root = join(d.data, 'mcp', 'fs');
    // what the server keeps in its own directory is not Frapto's to protect from it
    writeFileSync(join(root, 'cache'), 'x');
    const got = protectedRootsFor({ roots: [d.config, d.data, d.run], root, list });
    expect([...got].sort()).toEqual(
      [
        d.config,
        d.run,
        join(d.data, 'sessions'),
        join(d.data, 'trust'),
        join(d.data, 'audit.log'),
        join(d.data, 'mcp', 'other'),
        join(d.data, 'mcp', 'third'),
      ].sort(),
    );
    expect(got).not.toContain(d.data);
    expect(got).not.toContain(join(d.data, 'mcp'));
    expect(got).not.toContain(root);
  });

  it('a server that works in the project: the data directory is protected whole', () => {
    const d = lay();
    mkdirSync(join(d.data, 'mcp', 'fs'), { recursive: true });
    const got = protectedRootsFor({ roots: [d.config, d.data, d.run], root: d.project, list });
    expect([...got].sort()).toEqual([d.config, d.data, d.run].sort());
  });

  it('a directory that cannot be listed protects the directory itself (nothing is left open by a failure)', () => {
    const d = lay();
    mkdirSync(join(d.data, 'mcp', 'fs'), { recursive: true });
    const got = protectedRootsFor({
      roots: [d.config, d.data, d.run],
      root: join(d.data, 'mcp', 'fs'),
      list: () => {
        throw new Error('EACCES');
      },
    });
    // the path to the server cannot be told apart from the rest: the profile that results is refused, not wide open
    expect(got).toContain(d.data);
  });

  it('a protected root that is not an ancestor of the root is kept as it is, in order', () => {
    const d = lay();
    const got = protectedRootsFor({ roots: [d.run, d.config], root: d.project, list });
    expect(got).toEqual([d.run, d.config]);
  });

  it('a root that sits where the data directory is held (data inside the root) keeps data protected', () => {
    const d = lay();
    const got = protectedRootsFor({ roots: [d.data], root: base, list });
    expect(got).toEqual([d.data]);
  });

  it('a name next to the path is not mistaken for it (mcp/fs vs mcp/fs2 and mcp/fsx)', () => {
    const d = lay();
    for (const n of ['fs', 'fs2', 'fsx']) mkdirSync(join(d.data, 'mcp', n), { recursive: true });
    const got = protectedRootsFor({
      roots: [d.data],
      root: join(d.data, 'mcp', 'fs'),
      list,
    });
    expect([...got].sort()).toEqual([join(d.data, 'mcp', 'fs2'), join(d.data, 'mcp', 'fsx')]);
    // and the other way round: the server is `fs2`, the shorter name `fs` is somebody else's
    const back = protectedRootsFor({
      roots: [d.data],
      root: join(d.data, 'mcp', 'fs2'),
      list,
    });
    expect([...back].sort()).toEqual([join(d.data, 'mcp', 'fs'), join(d.data, 'mcp', 'fsx')]);
  });
});
