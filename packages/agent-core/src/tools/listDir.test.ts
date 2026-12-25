// SPDX-License-Identifier: Apache-2.0
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listDirTool } from './listDir.js';
import { makeBox, makeCtx, type Box } from './testbox.js';

const isWin = process.platform === 'win32';
const asRoot = process.getuid?.() === 0;
const POSIX_ONLY = ' (skipped on Windows: POSIX symlinks, links and FIFOs)';
const NEEDS_NON_ROOT =
  ' (skipped as root: root ignores permission bits; run under setpriv --reuid 65534)';

describe('list_dir', () => {
  let box: Box;
  beforeEach(() => {
    box = makeBox();
  });
  afterEach(() => box.cleanup());

  const run = async (args: unknown, ctxOpts: Parameters<typeof makeCtx>[1] = {}) => {
    const ctx = await makeCtx(box, ctxOpts);
    return listDirTool.run(listDirTool.parse(args), ctx);
  };
  const names = (c: string) => c.split('\n').filter((l) => !l.startsWith('['));

  it('has the plan shape: read, local, strict schema with an optional path', () => {
    expect(listDirTool.name).toBe('list_dir');
    expect(listDirTool.kind).toBe('read');
    expect(listDirTool.trust).toBe('local');
    expect(listDirTool.parameters).toMatchObject({ type: 'object', additionalProperties: false });
    expect(listDirTool.parameters).not.toHaveProperty('required');
    expect(listDirTool.parse({})).toEqual({});
    expect(() => listDirTool.parse({ path: 3 })).toThrow();
    expect(() => listDirTool.parse({ path: '' })).toThrow();
    expect(() => listDirTool.parse({ nope: 1 })).toThrow(/unknown/);
    expect(() => listDirTool.parse('x')).toThrow();
  });

  it('is sorted ascending, directories end in /, and the default path is the workspace root', async () => {
    mkdirSync(join(box.proj, 'zdir'));
    mkdirSync(join(box.proj, 'adir'));
    writeFileSync(join(box.proj, 'b.txt'), '');
    writeFileSync(join(box.proj, 'B.txt'), '');
    writeFileSync(join(box.proj, '.hidden'), '');
    const r = await run({});
    expect(r.isError).toBeFalsy();
    expect(names(r.content)).toEqual(['.hidden', 'B.txt', 'adir/', 'b.txt', 'fh/', 'zdir/']);
    const sub = await run({ path: 'adir' });
    expect(sub.content).toBe('(empty directory)');
  });

  it.skipIf(isWin)(
    'marks symbolic links and does not reveal where they point' + POSIX_ONLY + '',
    async () => {
      symlinkSync(box.outside, join(box.proj, 'lnk'));
      symlinkSync('nowhere', join(box.proj, 'dangling'));
      const r = await run({});
      expect(names(r.content)).toEqual(['dangling@', 'fh/', 'lnk@']);
      expect(r.content).not.toContain(box.outside);
    },
  );

  it('is capped at 1000 entries with the total in the marker', async () => {
    for (let i = 0; i < 1200; i++)
      writeFileSync(join(box.proj, `f${String(i).padStart(4, '0')}`), '');
    const r = await run({});
    const list = names(r.content);
    expect(list).toHaveLength(1000);
    expect(list[0]).toBe('f0000');
    expect(list[998]).toBe('f0998');
    expect(r.content).toMatch(/\[truncated: showing the first 1000 of 1201 entries/);
  });

  it('is capped by the character budget as well', async () => {
    const long = 'n'.repeat(200);
    for (let i = 0; i < 200; i++) writeFileSync(join(box.proj, `${long}${i}`), '');
    const r = await run({}, { limits: { maxToolResultChars: 10_000 } });
    expect(r.content.length).toBeLessThan(10_000);
    expect(r.content).toMatch(/\[truncated: .*output size/);
  });

  it('hides protected entries and counts them (the Frapto run directory is protected)', async () => {
    mkdirSync(join(box.fh, 'run'), { recursive: true });
    writeFileSync(join(box.fh, 'run', 'relay.json'), '{"token":"X"}');
    writeFileSync(join(box.fh, 'note.txt'), '');
    const r = await run({ path: 'fh' });
    expect(names(r.content)).toEqual(['note.txt']);
    expect(r.content).toMatch(/\[1 protected entry not shown\]/);
    const direct = await run({ path: 'fh/run' });
    expect(direct.isError).toBe(true);
    expect(direct.content).toMatch(/protected/);
    expect(direct.content).not.toContain('relay.json');
  });

  it.skipIf(isWin)('hides a hard link to a protected file' + POSIX_ONLY + '', async () => {
    mkdirSync(join(box.fh, 'run'), { recursive: true });
    writeFileSync(join(box.fh, 'run', 'relay.json'), '{"token":"X"}');
    linkSync(join(box.fh, 'run', 'relay.json'), join(box.proj, 'innocent.txt'));
    writeFileSync(join(box.proj, 'ok.txt'), '');
    const r = await run({});
    expect(names(r.content)).toEqual(['fh/', 'ok.txt']);
    expect(r.content).toMatch(/1 protected entry/);
  });

  it('errors are clear: missing, a file, outside through a link, invalid', async () => {
    writeFileSync(join(box.proj, 'a.txt'), '');
    const missing = await run({ path: 'nope' });
    expect(missing.isError).toBe(true);
    expect(missing.content).toMatch(/does not exist/);
    expect(missing.content).not.toContain(box.proj);
    const file = await run({ path: 'a.txt' });
    expect(file.isError).toBe(true);
    expect(file.content).toMatch(/not a directory.*read_file/);
    if (!isWin) {
      symlinkSync(box.outside, join(box.proj, 'out'));
      writeFileSync(join(box.outside, 'leak.txt'), '');
      const out = await run({ path: 'out' });
      expect(out.isError).toBe(true);
      expect(out.content).not.toContain('leak.txt');
    }
    const invalid = await run({ path: 'a\0b' });
    expect(invalid.isError).toBe(true);
  });

  it('an absolute path outside the workspace is listed (the permission engine asks first)', async () => {
    writeFileSync(join(box.outside, 'o.txt'), '');
    const r = await run({ path: box.outside });
    expect(r.isError).toBeFalsy();
    expect(names(r.content)).toEqual(['o.txt']);
  });

  it.skipIf(isWin)(
    'control characters in names are shown escaped and cannot forge lines' + POSIX_ONLY + '',
    async () => {
      writeFileSync(join(box.proj, 'a\nfake.txt'), '');
      writeFileSync(join(box.proj, 'b\x1b[31m.txt'), '');
      const r = await run({});
      expect(r.content).toContain('a\\x0afake.txt');
      expect(r.content).not.toContain('\x1b');
      expect(names(r.content)).not.toContain('fake.txt');
    },
  );

  it.skipIf(isWin || asRoot)(
    'an unreadable directory is reported without the path' + NEEDS_NON_ROOT + '',
    async () => {
      mkdirSync(join(box.proj, 'locked'));
      const { chmodSync } = await import('node:fs');
      chmodSync(join(box.proj, 'locked'), 0o000);
      try {
        const r = await run({ path: 'locked' });
        expect(r.isError).toBe(true);
        expect(r.content).toMatch(/permission denied/);
        expect(r.content).not.toContain(box.proj);
      } finally {
        chmodSync(join(box.proj, 'locked'), 0o700);
      }
    },
  );

  it('an aborted signal returns an error marker', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await run({}, { signal: ac.signal });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/aborted/);
  });

  it('describe reports the real path', async () => {
    const ctx = await makeCtx(box);
    mkdirSync(join(box.proj, 'src'));
    expect((await listDirTool.describe({ path: 'src' }, ctx)).paths).toEqual([
      join(box.proj, 'src'),
    ]);
    expect((await listDirTool.describe({}, ctx)).paths).toEqual([box.proj]);
  });
});
