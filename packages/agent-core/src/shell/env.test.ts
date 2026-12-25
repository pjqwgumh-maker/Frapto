// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from 'vitest';
import { buildChildEnv } from './env.js';
import { execShell } from './exec.js';

const none = { passthrough: [] as string[] };

describe('buildChildEnv', () => {
  it('keeps the allow-listed names and nothing else', () => {
    const env = buildChildEnv(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/u',
        USER: 'u',
        LOGNAME: 'u',
        SHELL: '/bin/zsh',
        LANG: 'en_US.UTF-8',
        LC_TIME: 'ja_JP.UTF-8',
        TMPDIR: '/tmp',
        PWD: '/somewhere',
        NODE_ENV: 'test',
        CI: 'true',
        EDITOR: 'vim',
        SOME_OTHER: 'x',
        LD_PRELOAD: '/evil.so',
        NODE_OPTIONS: '--require /evil.js',
        BASH_ENV: '/evil',
        HTTPS_PROXY: 'http://user:pw@proxy:3128',
      },
      none,
    );
    expect(env['PATH']).toBe('/usr/bin:/bin');
    expect(env['HOME']).toBe('/home/u');
    expect(env['USER']).toBe('u');
    expect(env['LOGNAME']).toBe('u');
    expect(env['SHELL']).toBe('/bin/zsh');
    expect(env['LANG']).toBe('en_US.UTF-8');
    expect(env['LC_TIME']).toBe('ja_JP.UTF-8');
    expect(env['TMPDIR']).toBe('/tmp');
    expect(env['PWD']).toBe('/somewhere');
    expect(env['NODE_ENV']).toBe('test');
    expect(env['CI']).toBe('true');
    for (const gone of [
      'EDITOR',
      'SOME_OTHER',
      'LD_PRELOAD',
      'NODE_OPTIONS',
      'BASH_ENV',
      'HTTPS_PROXY',
    ]) {
      expect(env, gone).not.toHaveProperty(gone);
    }
  });

  it('FRAPTO_*, tokens, secrets, passwords, keys, credentials and cloud variables are removed', () => {
    const env = buildChildEnv(
      {
        PATH: '/usr/bin',
        HOME: '/h',
        FRAPTO_RELAY_TOKEN: 'canary-token-1',
        FRAPTO_RELAY_URL: 'http://127.0.0.1:1',
        FRAPTO_HOME: '/fh',
        frapto_lowercase: 'x',
        GITHUB_TOKEN: 'canary-2',
        GH_TOKEN: 'canary-3',
        OPENAI_API_KEY: 'canary-4',
        ANTHROPIC_API_KEY: 'canary-5',
        AWS_SECRET_ACCESS_KEY: 'canary-6',
        AWS_ACCESS_KEY_ID: 'canary-7',
        AWS_SESSION_TOKEN: 'canary-8',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        MY_PASSWORD: 'canary-9',
        DB_CREDENTIALS: 'canary-10',
        NPM_TOKEN: 'canary-11',
        GOOGLE_APPLICATION_CREDENTIALS: '/k.json',
        KUBECONFIG: '/k',
      },
      none,
    );
    expect(Object.keys(env).sort()).toEqual(
      ['GIT_TERMINAL_PROMPT', 'HOME', 'LANG', 'NO_COLOR', 'PAGER', 'PATH', 'TERM'].sort(),
    );
    expect(JSON.stringify(env)).not.toMatch(/canary/);
  });

  it('passthrough adds a named variable, also one that looks like a secret, but never FRAPTO_*', () => {
    const parent = {
      PATH: '/usr/bin',
      MY_TOOL_TOKEN: 'chosen-by-the-person',
      EDITOR: 'vim',
      FRAPTO_RELAY_TOKEN: 'canary-token',
      FRAPTO_HOME: '/fh',
      Frapto_Mixed: 'x',
      NOT_LISTED_TOKEN: 'no',
    };
    const env = buildChildEnv(parent, {
      passthrough: [
        'MY_TOOL_TOKEN',
        'EDITOR',
        'FRAPTO_RELAY_TOKEN',
        'FRAPTO_HOME',
        'Frapto_Mixed',
        'MISSING',
      ],
    });
    expect(env['MY_TOOL_TOKEN']).toBe('chosen-by-the-person');
    expect(env['EDITOR']).toBe('vim');
    expect(env).not.toHaveProperty('FRAPTO_RELAY_TOKEN');
    expect(env).not.toHaveProperty('FRAPTO_HOME');
    expect(env).not.toHaveProperty('Frapto_Mixed');
    expect(env).not.toHaveProperty('NOT_LISTED_TOKEN');
    expect(env).not.toHaveProperty('MISSING');
  });

  it('passthrough names are exact: patterns, empty names and names with "=" match nothing', () => {
    const parent = { PATH: '/usr/bin', A_TOKEN: '1', B_TOKEN: '2', X: '3' };
    const env = buildChildEnv(parent, {
      passthrough: ['*', '*_TOKEN', 'A_*', '', 'X=Y', ' X', 'X '],
    });
    expect(env).not.toHaveProperty('A_TOKEN');
    expect(env).not.toHaveProperty('B_TOKEN');
    expect(env).not.toHaveProperty('X');
  });

  it('does not modify the parent environment', () => {
    const parent = { PATH: '/usr/bin:rel', FRAPTO_X: '1', LANG: 'C' };
    const copy = { ...parent };
    buildChildEnv(parent, none);
    expect(parent).toEqual(copy);
  });

  it('PATH loses empty and relative entries, and falls back to a default when nothing absolute is left', () => {
    const p = (path: string): string | undefined => buildChildEnv({ PATH: path }, none)['PATH'];
    expect(p(':/usr/bin::./bin:rel:/bin:.')).toBe('/usr/bin:/bin');
    expect(p('.')).toBe('/usr/local/bin:/usr/bin:/bin');
    expect(p('')).toBe('/usr/local/bin:/usr/bin:/bin');
    expect(buildChildEnv({}, none)).not.toHaveProperty('PATH');
  });

  it('forces quiet, non-interactive settings; passthrough can keep the inherited TERM', () => {
    const env = buildChildEnv({ PATH: '/bin', TERM: 'xterm-256color', NO_COLOR: '' }, none);
    expect(env['TERM']).toBe('dumb');
    expect(env['NO_COLOR']).toBe('1');
    expect(env['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(env['PAGER']).toBe('cat');
    const kept = buildChildEnv({ PATH: '/bin', TERM: 'xterm-256color' }, { passthrough: ['TERM'] });
    expect(kept['TERM']).toBe('xterm-256color');
  });

  it('makes the locale UTF-8 unless it already is', () => {
    expect(buildChildEnv({ PATH: '/bin' }, none)['LANG']).toBe('C.UTF-8');
    expect(buildChildEnv({ PATH: '/bin', LANG: 'C' }, none)['LANG']).toBe('C.UTF-8');
    expect(buildChildEnv({ PATH: '/bin', LANG: 'ja_JP.eucJP' }, none)['LANG']).toBe('C.UTF-8');
    expect(buildChildEnv({ PATH: '/bin', LANG: 'en_US.utf8' }, none)['LANG']).toBe('en_US.utf8');
    expect(buildChildEnv({ PATH: '/bin' }, none, 'darwin')['LANG']).toBe('en_US.UTF-8');
    // LC_ALL beats LANG: a non-UTF-8 LC_ALL is dropped, a UTF-8 one is kept
    const dropped = buildChildEnv(
      { PATH: '/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C', LC_CTYPE: 'POSIX' },
      none,
    );
    expect(dropped).not.toHaveProperty('LC_ALL');
    expect(dropped).not.toHaveProperty('LC_CTYPE');
    expect(dropped['LANG']).toBe('C.UTF-8');
    const kept = buildChildEnv({ PATH: '/bin', LC_ALL: 'de_DE.UTF-8', LANG: 'C' }, none);
    expect(kept['LC_ALL']).toBe('de_DE.UTF-8');
  });

  it('skips values that cannot be passed to a process (NUL) and odd names', () => {
    const env = buildChildEnv({ PATH: '/bin', HOME: 'a\0b', 'A=B': 'x' }, none);
    expect(env).not.toHaveProperty('HOME');
    expect(env).not.toHaveProperty('A=B');
  });

  it('only the real locale categories pass: an LC_ name that looks like a secret is dropped (canaries)', () => {
    const real = {
      LC_ALL: 'de_DE.UTF-8',
      LC_CTYPE: 'de_DE.UTF-8',
      LC_NUMERIC: 'C',
      LC_TIME: 'ja_JP.UTF-8',
      LC_COLLATE: 'C',
      LC_MONETARY: 'C',
      LC_MESSAGES: 'C',
      LC_PAPER: 'C',
      LC_NAME: 'C',
      LC_ADDRESS: 'C',
      LC_TELEPHONE: 'C',
      LC_MEASUREMENT: 'C',
      LC_IDENTIFICATION: 'C',
    };
    const env = buildChildEnv(
      {
        PATH: '/bin',
        ...real,
        LC_MY_TOKEN: 'LEAK1',
        LC_API_KEY: 'LEAK2',
        LC_SECRET: 'LEAK3',
        LC_ANYTHING: 'LEAK4',
        LC_: 'LEAK5',
        lc_time: 'LEAK6',
      },
      none,
    );
    for (const [k, v] of Object.entries(real)) expect(env[k], k).toBe(v);
    for (const k of ['LC_MY_TOKEN', 'LC_API_KEY', 'LC_SECRET', 'LC_ANYTHING', 'LC_', 'lc_time']) {
      expect(env, k).not.toHaveProperty(k);
    }
    expect(JSON.stringify(env)).not.toContain('LEAK');
  });

  it('Windows: a name differing only in case is replaced, never duplicated (UNVERIFIED: no Windows run)', () => {
    const env = buildChildEnv(
      { Path: 'C:\\Windows', Term: 'xterm', Lang: 'C', lc_all: 'C', No_Color: '0', Pager: 'less' },
      { passthrough: ['No_Color'] },
      'win32',
    );
    const upper = Object.keys(env).map((k) => k.toUpperCase());
    expect(new Set(upper).size, JSON.stringify(Object.keys(env))).toBe(upper.length);
    const get = (n: string): string | undefined =>
      env[Object.keys(env).find((k) => k.toUpperCase() === n) ?? ''];
    expect(get('TERM')).toBe('dumb');
    expect(get('PAGER')).toBe('cat');
    expect(get('NO_COLOR')).toBe('0'); // listed: the person's choice wins, whatever the spelling
    expect(get('LANG')).toMatch(/UTF-8$/);
    expect(get('LC_ALL')).toBeUndefined();
  });

  it('Windows: PATH keeps only absolute entries (UNVERIFIED: no Windows run)', () => {
    const env = buildChildEnv(
      { Path: 'C:\\Windows;tools;..\\bin;\\\\server\\share;D:/x;.;;relative\\path' },
      none,
      'win32',
    );
    expect(env['Path']).toBe('C:\\Windows;\\\\server\\share;D:/x');
  });

  it('Windows names are matched without regard to case (UNVERIFIED: no Windows run)', () => {
    const env = buildChildEnv(
      {
        Path: 'C:\\Windows;.;C:\\bin;',
        SystemRoot: 'C:\\Windows',
        ComSpec: 'cmd.exe',
        PathExt: '.EXE',
        GITHUB_TOKEN: 'x',
        Frapto_Home: 'x',
      },
      none,
      'win32',
    );
    expect(env['Path']).toBe('C:\\Windows;C:\\bin');
    expect(env['SystemRoot']).toBe('C:\\Windows');
    expect(env['PathExt']).toBe('.EXE');
    expect(env).not.toHaveProperty('GITHUB_TOKEN');
    expect(env).not.toHaveProperty('Frapto_Home');
  });
});

// The real thing: set canaries in THIS process, run the `env` command with the built environment, look at what it sees.
describe.skipIf(process.platform === 'win32')(
  'a real child process sees none of the secrets',
  () => {
    const canaries: Record<string, string> = {
      FRAPTO_RELAY_TOKEN: 'CANARY-relay-token-7f3a',
      FRAPTO_HOME: '/CANARY-frapto-home',
      FRAPTO_RELAY_URL: 'http://127.0.0.1:CANARY',
      OPENAI_API_KEY: 'CANARY-openai-8c1d',
      ANTHROPIC_API_KEY: 'CANARY-anthropic-2b9e',
      GITHUB_TOKEN: 'CANARY-github-5d0a',
      AWS_SECRET_ACCESS_KEY: 'CANARY-aws-1e44',
      SSH_AUTH_SOCK: '/CANARY-ssh-agent',
      DB_PASSWORD: 'CANARY-db-pw-90ab',
      SERVICE_CREDENTIAL: 'CANARY-cred-33cc',
      ONLY_IF_LISTED_TOKEN: 'CANARY-listed-4411',
      LC_MY_TOKEN: 'CANARY-lc-token-6a6a',
      LC_API_KEY: 'CANARY-lc-key-7b7b',
      LC_SECRET: 'CANARY-lc-secret-8c8c',
    };
    const saved: Record<string, string | undefined> = {};
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    async function envSeenByChild(passthrough: string[]): Promise<string> {
      for (const [k, v] of Object.entries(canaries)) {
        saved[k] = process.env[k];
        process.env[k] = v;
      }
      const r = await execShell({
        command: 'env',
        cwd: process.cwd(),
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        env: buildChildEnv(process.env, { passthrough }),
        maxCaptureBytes: 1024 * 1024,
      });
      expect(r.exitCode).toBe(0);
      return r.output;
    }

    it('prints no canary, and not even the name of a FRAPTO_ variable', async () => {
      const out = await envSeenByChild([]);
      expect(out).not.toContain('CANARY');
      expect(out).not.toMatch(/FRAPTO_/i);
      expect(out).not.toMatch(/SSH_AUTH_SOCK|API_KEY|GITHUB_TOKEN|AWS_/);
      expect(out).toMatch(/^PATH=/m);
      expect(out).toMatch(/^HOME=/m);
      expect(out).toMatch(/^TERM=dumb$/m);
      expect(out).toMatch(/^NO_COLOR=1$/m);
    });

    it('a variable the person listed arrives, FRAPTO_ ones still do not', async () => {
      const out = await envSeenByChild([
        'ONLY_IF_LISTED_TOKEN',
        'FRAPTO_RELAY_TOKEN',
        'FRAPTO_HOME',
      ]);
      expect(out).toContain('ONLY_IF_LISTED_TOKEN=CANARY-listed-4411');
      expect(out).not.toContain('CANARY-relay-token');
      expect(out).not.toContain('CANARY-frapto-home');
      expect(out).not.toContain('CANARY-openai');
    });
  },
);
