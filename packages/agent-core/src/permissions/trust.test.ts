// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants as fsc } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadProjectRules, loadUserRules, openTrustStore } from './trust.js';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const posix = process.platform !== 'win32';

let base: string;
let proj: string;
let data: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-trust-')));
  proj = join(base, 'proj');
  data = join(base, 'data');
  mkdirSync(join(proj, '.frapto'), { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const FILE = `
[[allow]]
tool = "run_command"
match = ["npm test"]

[[deny]]
tool = "run_command"
match = ["make deploy*"]
`;
const put = (text: string): void => writeFileSync(join(proj, '.frapto', 'permissions.toml'), text);

describe('trust store', () => {
  it('records and finds a pair; unknown pairs are not trusted', async () => {
    const s = openTrustStore(data);
    expect(await s.isTrusted('/p', sha('a'))).toBe(false);
    await s.trust('/p', sha('a'));
    expect(await s.isTrusted('/p', sha('a'))).toBe(true);
    expect(await s.isTrusted('/p', sha('b'))).toBe(false);
    expect(await s.isTrusted('/q', sha('a'))).toBe(false);
    // persisted: a second store on the same directory sees it
    expect(await openTrustStore(data).isTrusted('/p', sha('a'))).toBe(true);
  });

  it('a new hash for a project replaces the old one (one trust per project)', async () => {
    const s = openTrustStore(data);
    await s.trust('/p', sha('a'));
    await s.trust('/p', sha('b'));
    expect(await s.isTrusted('/p', sha('a'))).toBe(false);
    expect(await s.isTrusted('/p', sha('b'))).toBe(true);
  });

  it.skipIf(!posix)(
    'the file is 0600 in a 0700 directory, written atomically (no leftovers)',
    async () => {
      const s = openTrustStore(data);
      await Promise.all([
        s.trust('/p1', sha('1')),
        s.trust('/p2', sha('2')),
        s.trust('/p3', sha('3')),
      ]);
      expect(statSync(join(data, 'trusted-projects.json')).mode & 0o777).toBe(0o600);
      expect(statSync(data).mode & 0o777).toBe(0o700);
      expect(readdirSync(data)).toEqual(['trusted-projects.json']);
      for (const p of ['/p1', '/p2', '/p3'])
        expect(await s.isTrusted(p, sha(p.slice(2)))).toBe(true);
      JSON.parse(readFileSync(join(data, 'trusted-projects.json'), 'utf8'));
    },
  );

  it('a damaged, wrong-shaped or oversized file trusts nobody', async () => {
    mkdirSync(data, { recursive: true });
    const f = join(data, 'trusted-projects.json');
    for (const text of [
      '{not json',
      '[]',
      'null',
      '{"projects":"x"}',
      `{"projects":[{"root":"/p","sha256":"zz"}]}`,
      `{"projects":[{"root":1,"sha256":"${sha('a')}"}]}`,
    ]) {
      writeFileSync(f, text, { mode: 0o600 });
      expect(await openTrustStore(data).isTrusted('/p', sha('a')), text).toBe(false);
    }
    writeFileSync(f, ' '.repeat(2 * 1024 * 1024), { mode: 0o600 });
    expect(await openTrustStore(data).isTrusted('/p', sha('a'))).toBe(false);
  });

  it.skipIf(!posix)('a file that others can write, or a link, is not believed', async () => {
    const s = openTrustStore(data);
    await s.trust('/p', sha('a'));
    const f = join(data, 'trusted-projects.json');
    chmodSync(f, 0o666);
    expect(await openTrustStore(data).isTrusted('/p', sha('a'))).toBe(false);
    chmodSync(f, 0o600);
    expect(await openTrustStore(data).isTrusted('/p', sha('a'))).toBe(true);
    const real = join(base, 'elsewhere.json');
    writeFileSync(real, readFileSync(f), { mode: 0o600 });
    rmSync(f);
    symlinkSync(real, f);
    expect(await openTrustStore(data).isTrusted('/p', sha('a'))).toBe(false);
  });

  it('refuses a malformed hash and root', async () => {
    const s = openTrustStore(data);
    await expect(s.trust('/p', 'abc')).rejects.toThrow();
    await expect(s.trust('', sha('a'))).rejects.toThrow();
    expect(await s.isTrusted('/p', 'abc')).toBe(false);
    expect(existsSync(join(data, 'trusted-projects.json'))).toBe(false);
  });

  it('keeps at most 500 projects (the oldest go)', async () => {
    const s = openTrustStore(data);
    for (let i = 0; i < 503; i++) await s.trust(`/p${i}`, sha(String(i)));
    expect(await s.isTrusted('/p0', sha('0'))).toBe(false);
    expect(await s.isTrusted('/p502', sha('502'))).toBe(true);
  });
});

describe('loadProjectRules', () => {
  it('no file: nothing, no problem', async () => {
    rmSync(join(proj, '.frapto'), { recursive: true });
    const r = await loadProjectRules({ root: proj, store: openTrustStore(data) });
    expect(r).toEqual({
      rules: { allow: [], deny: [] },
      trusted: false,
      ignoredAllowCount: 0,
      problems: [],
    });
  });

  it('allow rules are ignored until trusted; deny rules always apply', async () => {
    put(FILE);
    const store = openTrustStore(data);
    const r = await loadProjectRules({ root: proj, store });
    expect(r.trusted).toBe(false);
    expect(r.rules.allow).toEqual([]);
    expect(r.rules.deny).toHaveLength(1);
    expect(r.ignoredAllowCount).toBe(1);
    expect(r.problems).toEqual([]);
  });

  it('a project that has only deny rules needs no trust', async () => {
    put('[[deny]]\ntool = "run_command"\nmatch = ["x"]\n');
    const r = await loadProjectRules({ root: proj, store: openTrustStore(data) });
    expect(r.rules.deny).toHaveLength(1);
    expect(r.ignoredAllowCount).toBe(0);
  });

  it('a person says yes: the rules apply, the pair is recorded, and the next start does not ask', async () => {
    put(FILE);
    const store = openTrustStore(data);
    const shown: string[] = [];
    const r = await loadProjectRules({
      root: proj,
      store,
      ask: (s) => {
        shown.push(s);
        return Promise.resolve(true);
      },
    });
    expect(r.trusted).toBe(true);
    expect(r.rules.allow).toHaveLength(1);
    expect(r.ignoredAllowCount).toBe(0);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain('npm test');
    expect(shown[0]).toContain(realpathSync(proj));
    let asked = 0;
    const again = await loadProjectRules({
      root: proj,
      store: openTrustStore(data),
      ask: () => {
        asked++;
        return Promise.resolve(false);
      },
    });
    expect(asked).toBe(0);
    expect(again.trusted).toBe(true);
    expect(await store.isTrusted(realpathSync(proj), sha(FILE))).toBe(true);
  });

  it('the question names the pair a yes records, so a caller that answers later can record the same one', async () => {
    put(FILE);
    const store = openTrustStore(data);
    const offers: { key: string; sha256: string }[] = [];
    const r = await loadProjectRules({
      root: proj,
      store,
      ask: (_s, offer) => {
        offers.push(offer);
        return Promise.resolve(false);
      },
    });
    expect(r.trusted).toBe(false);
    expect(offers).toEqual([{ key: realpathSync(proj), sha256: sha(FILE) }]);
    // recording that pair later is exactly what a yes would have done
    await store.trust(offers[0]?.key ?? '', offers[0]?.sha256 ?? '');
    const again = await loadProjectRules({ root: proj, store: openTrustStore(data) });
    expect(again.trusted).toBe(true);
    expect(again.rules.allow).toHaveLength(1);
  });

  it('no, an error, or anything but true means untrusted and nothing is recorded', async () => {
    put(FILE);
    for (const ask of [
      () => Promise.resolve(false),
      () => Promise.reject(new Error('closed')),
      () => Promise.resolve('yes' as never),
      () => Promise.resolve(1 as never),
      () => {
        throw new Error('sync');
      },
    ]) {
      const store = openTrustStore(data);
      const r = await loadProjectRules({ root: proj, store, ask });
      expect(r.trusted).toBe(false);
      expect(r.rules.allow).toEqual([]);
    }
    expect(existsSync(join(data, 'trusted-projects.json'))).toBe(false);
  });

  it('a change of the file, by one byte, revokes the trust', async () => {
    put(FILE);
    const store = openTrustStore(data);
    await loadProjectRules({ root: proj, store, ask: () => Promise.resolve(true) });
    put(FILE + '\n# one more line\n');
    const r = await loadProjectRules({ root: proj, store });
    expect(r.trusted).toBe(false);
    expect(r.rules.allow).toEqual([]);
    expect(r.ignoredAllowCount).toBe(1);
    put(FILE.replace('npm test', 'npm run x'));
    expect((await loadProjectRules({ root: proj, store })).trusted).toBe(false);
  });

  it('trust belongs to the project: the same file in another directory is not trusted', async () => {
    put(FILE);
    const store = openTrustStore(data);
    await loadProjectRules({ root: proj, store, ask: () => Promise.resolve(true) });
    const other = join(base, 'other');
    mkdirSync(join(other, '.frapto'), { recursive: true });
    writeFileSync(join(other, '.frapto', 'permissions.toml'), FILE);
    expect((await loadProjectRules({ root: other, store })).trusted).toBe(false);
  });

  it.skipIf(!posix)(
    'trust is by real path: a link to the project finds the same trust',
    async () => {
      put(FILE);
      const store = openTrustStore(data);
      await loadProjectRules({ root: proj, store, ask: () => Promise.resolve(true) });
      const link = join(base, 'link');
      symlinkSync(proj, link);
      expect((await loadProjectRules({ root: link, store })).trusted).toBe(true);
    },
  );

  it('a malformed file grants nothing, keeps its valid deny rules, and the problem names no content', async () => {
    const canary = 'CANARY-IN-PROJECT-FILE';
    put(`${FILE}\n[[allow]]\ntool = "run_command"\nmatch = []\n${canary} = 1\n`);
    const store = openTrustStore(data);
    await store.trust(
      realpathSync(proj),
      sha(readFileSync(join(proj, '.frapto', 'permissions.toml'), 'utf8')),
    );
    const r = await loadProjectRules({ root: proj, store, ask: () => Promise.resolve(true) });
    expect(r.trusted).toBe(false);
    expect(r.rules.allow).toEqual([]);
    expect(r.rules.deny).toHaveLength(1);
    expect(r.problems.length).toBeGreaterThan(0);
    expect(r.ignoredAllowCount).toBe(1);
    expect(r.problems.join()).not.toContain(canary);
  });

  it('invalid TOML, invalid UTF-8 and an oversized file are problems and grant nothing', async () => {
    const file = join(proj, '.frapto', 'permissions.toml');
    for (const bytes of [
      Buffer.from('[[allow\n'),
      Buffer.from([0xff, 0xfe, 0x41]),
      Buffer.alloc(300_000, 0x23),
    ]) {
      writeFileSync(file, bytes);
      const store = openTrustStore(data);
      const r = await loadProjectRules({ root: proj, store, ask: () => Promise.resolve(true) });
      expect(r.rules).toEqual({ allow: [], deny: [] });
      expect(r.trusted).toBe(false);
      expect(r.problems).toHaveLength(1);
    }
  });

  it.skipIf(!posix)(
    'a symlinked file, a symlinked .frapto and a non-regular file are not read',
    async () => {
      const file = join(proj, '.frapto', 'permissions.toml');
      const real = join(base, 'real.toml');
      writeFileSync(real, FILE);
      symlinkSync(real, file);
      let r = await loadProjectRules({
        root: proj,
        store: openTrustStore(data),
        ask: () => Promise.resolve(true),
      });
      expect(r.rules).toEqual({ allow: [], deny: [] });
      expect(r.problems).toHaveLength(1);
      rmSync(file);
      mkdirSync(file);
      r = await loadProjectRules({
        root: proj,
        store: openTrustStore(data),
        ask: () => Promise.resolve(true),
      });
      expect(r.rules).toEqual({ allow: [], deny: [] });
      expect(r.problems).toHaveLength(1);
      rmSync(join(proj, '.frapto'), { recursive: true });
      const elsewhere = join(base, 'dotfrapto');
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, 'permissions.toml'), FILE);
      symlinkSync(elsewhere, join(proj, '.frapto'));
      r = await loadProjectRules({
        root: proj,
        store: openTrustStore(data),
        ask: () => Promise.resolve(true),
      });
      expect(r.rules).toEqual({ allow: [], deny: [] });
      expect(r.problems).toHaveLength(1);
    },
  );

  it('what the person is shown is escaped, and a pattern with a control character is refused', async () => {
    const hostile = 'x\u202e' + 'y'.repeat(50);
    put(`[[allow]]\ntool = "run_command"\nmatch = [${JSON.stringify(hostile)}]\n`);
    let shown = '';
    await loadProjectRules({
      root: proj,
      store: openTrustStore(data),
      ask: (s) => {
        shown = s;
        return Promise.resolve(false);
      },
    });
    expect(shown).not.toContain('\u202e');
    expect(shown).toContain('yyyy');
  });

  it('says when a rule matches everything', async () => {
    put('[[allow]]\ntool = "run_command"\nmatch = ["*"]\n');
    let shown = '';
    await loadProjectRules({
      root: proj,
      store: openTrustStore(data),
      ask: (s) => {
        shown = s;
        return Promise.resolve(false);
      },
    });
    expect(shown).toMatch(/matches everything/);
  });

  it('a failure to save the trust leaves the rules off and says so', async () => {
    put(FILE);
    const store = {
      isTrusted: () => Promise.resolve(false),
      trust: () => Promise.reject(new Error('disk full')),
    };
    const r = await loadProjectRules({ root: proj, store, ask: () => Promise.resolve(true) });
    expect(r.trusted).toBe(false);
    expect(r.rules.allow).toEqual([]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).not.toContain('disk full');
  });

  it('a store that throws on lookup means untrusted', async () => {
    put(FILE);
    const store = {
      isTrusted: () => Promise.reject(new Error('x')),
      trust: () => Promise.resolve(),
    };
    const r = await loadProjectRules({ root: proj, store });
    expect(r.trusted).toBe(false);
    expect(r.rules.allow).toEqual([]);
  });
});

describe('loadUserRules', () => {
  it('reads the file; a missing file is fine', async () => {
    const f = join(base, 'permissions.toml');
    expect(await loadUserRules({ file: f })).toEqual({
      rules: { allow: [], deny: [] },
      problems: [],
    });
    writeFileSync(f, FILE);
    const r = await loadUserRules({ file: f });
    expect(r.rules.allow).toHaveLength(1);
    expect(r.rules.allow[0]?.source).toBe('user');
    expect(r.rules.deny).toHaveLength(1);
    expect(r.problems).toEqual([]);
  });

  it('any problem drops all allow rules and keeps the valid deny rules', async () => {
    const f = join(base, 'permissions.toml');
    writeFileSync(f, FILE + '\n[[allow]]\ntool = "run_command"\nmatch = [""]\n');
    const r = await loadUserRules({ file: f });
    expect(r.rules.allow).toEqual([]);
    expect(r.rules.deny).toHaveLength(1);
    expect(r.problems.length).toBeGreaterThan(0);
  });

  it.skipIf(!posix)('a link is not followed', async () => {
    const real = join(base, 'real.toml');
    writeFileSync(real, FILE);
    const f = join(base, 'permissions.toml');
    symlinkSync(real, f);
    const r = await loadUserRules({ file: f });
    expect(r.rules.allow).toEqual([]);
    expect(r.problems).toHaveLength(1);
  });
});

describe('what the person is asked to trust is complete and says what is broad', () => {
  const ask = async (
    toml: string,
  ): Promise<{
    shown: string;
    asked: boolean;
    r: Awaited<ReturnType<typeof loadProjectRules>>;
  }> => {
    put(toml);
    let shown = '';
    let asked = false;
    const r = await loadProjectRules({
      root: proj,
      store: openTrustStore(data),
      ask: (s) => {
        asked = true;
        shown = s;
        return Promise.resolve(true);
      },
    });
    return { shown, asked, r };
  };
  const allow = (...m: string[]): string =>
    `[[allow]]\ntool = "run_command"\nmatch = ${JSON.stringify(m)}\n`;

  it('a 900-character pattern is shown in full', async () => {
    const pat = `npm run ${'a'.repeat(900)}`;
    const { shown } = await ask(allow(pat));
    expect(shown).toContain(pat);
  });

  it.each([
    ['*', /matches everything/],
    ['**', /matches everything/],
    ['* *', /matches any program/],
    ['*x', /matches any program/],
    ['** **', /matches any program/],
    ['   *   rm', /matches any program/],
  ])('the pattern %j is marked as broad', async (pat, mark) => {
    const { shown } = await ask(allow(pat));
    expect(shown).toMatch(mark);
  });

  it('blanks inside a pattern are collapsed, so padding cannot push text out of sight', async () => {
    const { shown } = await ask(allow(`npm${' '.repeat(300)}test`));
    expect(shown).toContain('npm test');
    expect(shown).not.toContain('npm  test');
  });

  it('a narrow pattern is not marked as broad', async () => {
    const { shown } = await ask(allow('npm test', 'git status'));
    expect(shown).not.toMatch(/matches/);
  });

  it('every rule is listed (none is hidden behind "and N more")', async () => {
    const toml = Array.from({ length: 60 }, (_, i) => allow(`npm run task${i}`)).join('\n');
    const { shown } = await ask(toml);
    expect(shown).toContain('task59');
    expect(shown).not.toMatch(/and \d+ more/);
  });

  it('a pattern beyond the length the parser accepts is not offered for trust, and its allow rules are ignored', async () => {
    const { asked, r } = await ask(allow(`npm ${'a'.repeat(3000)}`));
    expect(asked).toBe(false);
    expect(r.rules.allow).toEqual([]);
    expect(r.trusted).toBe(false);
    expect(r.problems.length).toBeGreaterThan(0);
  });

  it('a file whose summary is too big is not offered either', async () => {
    const toml = Array.from({ length: 200 }, (_, i) =>
      allow(`npm run ${'b'.repeat(200)}${i}`),
    ).join('\n');
    const { asked, r } = await ask(toml);
    expect(asked).toBe(false);
    expect(r.rules.allow).toEqual([]);
  });
});

describe.skipIf(!posix)('a permission file that is not a regular file', () => {
  it('a FIFO as .frapto/permissions.toml is refused and does not hang the loader', async () => {
    const fifo = join(proj, '.frapto', 'permissions.toml');
    execFileSync('mkfifo', [fifo]);
    let timer: NodeJS.Timeout | undefined;
    const hang = new Promise<'hung'>((res) => {
      timer = setTimeout(() => res('hung'), 3000);
    });
    const load = loadProjectRules({ root: proj, store: openTrustStore(data) });
    const first = await Promise.race([load, hang]);
    clearTimeout(timer);
    if (first === 'hung') {
      // release the blocked reader (an open for writing wakes it) so nothing is left running, then fail
      try {
        closeSync(openSync(fifo, fsc.O_WRONLY | fsc.O_NONBLOCK));
      } catch {
        /* nobody was reading */
      }
      await load.catch(() => undefined);
      expect.fail('loadProjectRules hung on a FIFO');
    }
    expect(first.problems.join(' ')).toMatch(/not a regular file/);
    expect(first.rules.allow).toEqual([]);
  });
});

describe.skipIf(!posix)('the user permissions file must be private to the user', () => {
  it.each([0o666, 0o664, 0o646])(
    'mode %o: a problem is reported and allow rules are dropped',
    async (mode) => {
      const f = join(base, 'permissions.toml');
      writeFileSync(f, FILE);
      chmodSync(f, mode);
      const r = await loadUserRules({ file: f });
      expect(r.rules.allow).toEqual([]);
      expect(r.rules.deny).toHaveLength(1);
      expect(r.problems.join(' ')).toMatch(/writable by others/);
    },
  );
  it('mode 0600 and 0644 are fine', async () => {
    const f = join(base, 'permissions.toml');
    writeFileSync(f, FILE);
    for (const mode of [0o600, 0o644]) {
      chmodSync(f, mode);
      const r = await loadUserRules({ file: f });
      expect(r.problems).toEqual([]);
      expect(r.rules.allow).toHaveLength(1);
    }
  });
});

describe('a file that is not valid TOML', () => {
  it('says that its deny rules are ignored too', async () => {
    const f = join(base, 'permissions.toml');
    writeFileSync(f, '[[deny]]\ntool = "run_command\n');
    const r = await loadUserRules({ file: f });
    expect(r.problems.join(' ')).toMatch(/deny rules .*ignored/);
  });
});
