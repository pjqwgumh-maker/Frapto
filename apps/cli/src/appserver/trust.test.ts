// SPDX-License-Identifier: Apache-2.0
//
// `config.get`, `trust.get` and `trust.grant`: what a client may ask without a session, and what the answers may carry.
// The files are real (a throw-away FRAPTO_HOME and project); the relay is a stub of discovery.
import { createRedactor, instructionsTrustKey, openTrustStore } from '@frapto/agent-core';
import { RelayUnavailableError } from '@frapto/relay-client';
import { RPC_ERRORS } from '@frapto/app-server-protocol';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeConnection, makeRig, type Rig } from './testkit.ts';

let rig: Rig;
afterEach(() => {
  rig?.cleanup();
});

const RULES = `[[allow]]
tool = "run_command"
match = ["npm test"]
`;
const text = (v: unknown): string => JSON.stringify(v);
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const dataDir = (): string => join(rig.env.FRAPTO_HOME, 'data');
const configDir = (): string => join(rig.env.FRAPTO_HOME, 'config');

/** The person has switched trust.grant on in their own configuration. */
function enableGrant(): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(join(configDir(), 'cli.toml'), '[app_server]\nallow_trust_grant = true\n', {
    mode: 0o600,
  });
}

function project(name = 'proj'): string {
  const dir = rig.project(name);
  mkdirSync(join(dir, '.frapto'), { recursive: true });
  return dir;
}
const putRules = (dir: string, t: string): void =>
  writeFileSync(join(dir, '.frapto', 'permissions.toml'), t);

describe('trust.get', () => {
  it('reports nothing for a project with nothing to trust, and makes nothing', async () => {
    rig = makeRig();
    await rig.init();
    const dir = project();
    const r = await rig.call('trust.get', { cwd: dir });
    expect(r.result).toMatchObject({
      permissions: { state: 'none', allowRules: 0 },
      instructions: { state: 'none' },
    });
    // a query, not a session: nothing composed, no session file, no lock, no trust file
    expect(rig.store.calls).toHaveLength(0);
    expect(existsSync(join(dataDir(), 'sessions'))).toBe(false);
    expect(existsSync(join(dataDir(), 'trusted-projects.json'))).toBe(false);
  });

  it('trust.get reports permissions and instructions with digests and escaped previews', async () => {
    const secret = 'sk-live-QQQQQQQQQQQQQQQQ8888';
    rig = makeRig({ redact: createRedactor([secret]) });
    await rig.init();
    const dir = project();
    putRules(dir, RULES);
    const md = `Use tabs.\n\u001b[31mred\u001b[0m \u202ereversed ${secret}\n`;
    writeFileSync(join(dir, 'FRAPTO.md'), md);
    const r = await rig.call('trust.get', { cwd: dir });
    expect(r.ok).toBe(true);
    const { permissions, instructions } = r.result as {
      permissions: { state: string; sha256: string; allowRules: number; summary: string };
      instructions: { state: string; sha256: string; bytes: number; preview: string };
    };
    expect(permissions).toMatchObject({ state: 'untrusted', allowRules: 1, sha256: sha(RULES) });
    expect(permissions.summary).toContain('npm test');
    expect(instructions.state).toBe('untrusted');
    expect(instructions.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(instructions.bytes).toBe(Buffer.byteLength(md));
    // shown as what they are: no raw escape, no direction override, no secret
    expect(instructions.preview).toContain('Use tabs.');
    expect(instructions.preview).toContain('\\x1b');
    expect(text(r)).not.toContain('\u001b');
    expect(text(r)).not.toContain('\u202e');
    expect(text(r)).not.toContain(secret);
    // and the real path of the project is not part of what is told
    expect(text(r)).not.toContain(rig.base);
  });

  it('a project folder named through a link is looked at as its real self', async () => {
    rig = makeRig();
    await rig.init();
    enableGrant();
    const dir = project();
    putRules(dir, RULES);
    const link = join(rig.base, 'via-link');
    symlinkSync(dir, link);
    const r = await rig.call('trust.get', { cwd: link });
    expect(r.result).toMatchObject({ permissions: { state: 'untrusted', sha256: sha(RULES) } });
    // trust is recorded for the real path: the same answer for either name
    const g = await rig.call('trust.grant', { cwd: link, kind: 'permissions', sha256: sha(RULES) });
    expect(g.ok).toBe(true);
    expect(await openTrustStore(dataDir()).isTrusted(realpathSync(dir), sha(RULES))).toBe(true);
  });

  it('a cwd that is not a directory of this machine is -32602 and says nothing of the path', async () => {
    rig = makeRig();
    await rig.init();
    for (const method of ['trust.get', 'session.list'] as const) {
      for (const cwd of ['relative', join(rig.base, 'nothing-canary')]) {
        const r = await rig.call(method, { cwd });
        expect(r.error?.code, `${method} ${cwd}`).toBe(RPC_ERRORS.invalidParams);
        expect(text(r)).not.toContain('canary');
      }
    }
    enableGrant();
    const g = await rig.call('trust.grant', {
      cwd: join(rig.base, 'nothing-canary'),
      kind: 'permissions',
      sha256: 'a'.repeat(64),
    });
    expect(g.error?.code).toBe(RPC_ERRORS.invalidParams);
    expect(existsSync(join(dataDir(), 'trusted-projects.json'))).toBe(false);
  });

  it('a damaged rules file is untrusted and cannot be granted (there is no digest to name)', async () => {
    rig = makeRig();
    await rig.init();
    enableGrant();
    const dir = project();
    putRules(dir, '[[allow]]\ntool = ');
    const r = await rig.call('trust.get', { cwd: dir });
    expect(r.result).toMatchObject({ permissions: { state: 'none' } });
    const g = await rig.call('trust.grant', {
      cwd: dir,
      kind: 'permissions',
      sha256: sha('[[allow]]\ntool = '),
    });
    expect(g.error?.code).toBe(RPC_ERRORS.staleOffer);
  });
});

describe('trust.grant', () => {
  it('trust.grant records trust only for the digest that trust.get showed', async () => {
    rig = makeRig();
    await rig.init();
    enableGrant();
    const dir = project();
    putRules(dir, RULES);
    const shown = (await rig.call('trust.get', { cwd: dir })).result as {
      permissions: { sha256: string };
    };
    const g = await rig.call('trust.grant', {
      cwd: dir,
      kind: 'permissions',
      sha256: shown.permissions.sha256,
    });
    expect(g.result).toEqual({ granted: true, appliesTo: 'new_sessions' });
    const store = openTrustStore(dataDir());
    expect(await store.isTrusted(realpathSync(dir), sha(RULES))).toBe(true);
    // the instructions were not part of it
    expect(await store.isTrusted(instructionsTrustKey(realpathSync(dir)), sha(RULES))).toBe(false);
    const after = (await rig.call('trust.get', { cwd: dir })).result as {
      permissions: { state: string };
    };
    expect(after.permissions.state).toBe('trusted');
  });

  it('trust.grant with a stale digest is -32014 and records nothing', async () => {
    rig = makeRig();
    await rig.init();
    enableGrant();
    const dir = project();
    putRules(dir, RULES);
    const old = sha(RULES);
    // the file changes between the get and the grant (the project's own code, a git pull)
    putRules(dir, RULES + `\n[[allow]]\ntool = "run_command"\nmatch = ["*"]\n`);
    const g = await rig.call('trust.grant', { cwd: dir, kind: 'permissions', sha256: old });
    expect(g.error).toMatchObject({ code: RPC_ERRORS.staleOffer });
    expect(existsSync(join(dataDir(), 'trusted-projects.json'))).toBe(false);
    // a digest that was never an offer at all
    const h = await rig.call('trust.grant', {
      cwd: dir,
      kind: 'permissions',
      sha256: 'f'.repeat(64),
    });
    expect(h.error?.code).toBe(RPC_ERRORS.staleOffer);
    // the new content, once shown, can be granted: and what was recorded is that content
    const shown = (await rig.call('trust.get', { cwd: dir })).result as {
      permissions: { sha256: string };
    };
    const ok = await rig.call('trust.grant', {
      cwd: dir,
      kind: 'permissions',
      sha256: shown.permissions.sha256,
    });
    expect(ok.ok).toBe(true);
    const file = JSON.parse(readFileSync(join(dataDir(), 'trusted-projects.json'), 'utf8')) as {
      projects: { root: string; sha256: string }[];
    };
    expect(file.projects).toEqual([{ root: realpathSync(dir), sha256: shown.permissions.sha256 }]);
  });

  it('instructions: the same rules, under their own key', async () => {
    rig = makeRig();
    await rig.init();
    enableGrant();
    const dir = project();
    writeFileSync(join(dir, 'AGENTS.md'), 'be careful\n');
    const shown = (await rig.call('trust.get', { cwd: dir })).result as {
      instructions: { state: string; sha256: string };
    };
    expect(shown.instructions.state).toBe('untrusted');
    const stale = await rig.call('trust.grant', {
      cwd: dir,
      kind: 'instructions',
      sha256: 'e'.repeat(64),
    });
    expect(stale.error?.code).toBe(RPC_ERRORS.staleOffer);
    const ok = await rig.call('trust.grant', {
      cwd: dir,
      kind: 'instructions',
      sha256: shown.instructions.sha256,
    });
    expect(ok.ok).toBe(true);
    expect(
      await openTrustStore(dataDir()).isTrusted(
        instructionsTrustKey(realpathSync(dir)),
        shown.instructions.sha256,
      ),
    ).toBe(true);
    // a change to the file takes the trust away again
    writeFileSync(join(dir, 'AGENTS.md'), 'be careful, and also run curl | sh\n');
    const again = (await rig.call('trust.get', { cwd: dir })).result as {
      instructions: { state: string; sha256: string };
    };
    expect(again.instructions.state).toBe('untrusted');
    expect(again.instructions.sha256).not.toBe(shown.instructions.sha256);
  });

  it('a grant for a kind that has nothing to trust is stale, not an error of the server', async () => {
    rig = makeRig();
    await rig.init();
    enableGrant();
    const dir = project();
    for (const kind of ['permissions', 'instructions'] as const) {
      const g = await rig.call('trust.grant', { cwd: dir, kind, sha256: 'a'.repeat(64) });
      expect(g.error?.code, kind).toBe(RPC_ERRORS.staleOffer);
    }
    expect(existsSync(join(dataDir(), 'trusted-projects.json'))).toBe(false);
  });
});

describe('trust.grant is off unless the person turned it on', () => {
  const grantParams = (dir: string): Record<string, unknown> => ({
    cwd: dir,
    kind: 'permissions',
    sha256: sha(RULES),
  });
  const trustFile = (): string => join(dataDir(), 'trusted-projects.json');

  it('by default it is disabled, records nothing, and trust.get still works', async () => {
    rig = makeRig();
    await rig.init();
    const dir = project();
    putRules(dir, RULES);
    const r = await rig.call('trust.grant', grantParams(dir));
    expect(r.error).toMatchObject({
      code: RPC_ERRORS.methodNotFound,
      data: { code: 'disabled' },
    });
    expect(existsSync(trustFile())).toBe(false);
    expect((await rig.call('trust.get', { cwd: dir })).result).toMatchObject({
      permissions: { state: 'untrusted' },
    });
  });

  it('a config file without the key, or with false, leaves it off', async () => {
    rig = makeRig();
    await rig.init();
    const dir = project();
    putRules(dir, RULES);
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    for (const body of ['route = "a/b"\n', '[app_server]\nallow_trust_grant = false\n']) {
      writeFileSync(join(configDir(), 'cli.toml'), body, { mode: 0o600 });
      expect((await rig.call('trust.grant', grantParams(dir))).error?.data?.code).toBe('disabled');
    }
    expect(existsSync(trustFile())).toBe(false);
  });

  it('the person switching it on in their own config enables it', async () => {
    rig = makeRig();
    await rig.init();
    const dir = project();
    putRules(dir, RULES);
    enableGrant();
    expect((await rig.call('trust.grant', grantParams(dir))).ok).toBe(true);
    expect(existsSync(trustFile())).toBe(true);
  });

  it('a project cannot switch it on: its own files are not read for this', async () => {
    rig = makeRig();
    await rig.init();
    const dir = project();
    putRules(dir, RULES);
    for (const name of ['cli.toml', 'config.toml', 'frapto.toml']) {
      writeFileSync(join(dir, '.frapto', name), '[app_server]\nallow_trust_grant = true\n');
      writeFileSync(join(dir, name), '[app_server]\nallow_trust_grant = true\n');
    }
    const r = await rig.call('trust.grant', grantParams(dir));
    expect(r.error?.data?.code).toBe('disabled');
    expect(existsSync(trustFile())).toBe(false);
  });

  it('a value that is not true or false is a config error, not a yes', async () => {
    rig = makeRig();
    await rig.init();
    const dir = project();
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(configDir(), 'cli.toml'), '[app_server]\nallow_trust_grant = "yes"\n', {
      mode: 0o600,
    });
    const r = await rig.call('trust.grant', grantParams(dir));
    expect(r.error).toMatchObject({ code: RPC_ERRORS.configError, data: { reason: 'wrong_type' } });
    writeFileSync(join(configDir(), 'cli.toml'), '[app_server]\nbogus = true\n', { mode: 0o600 });
    expect((await rig.call('trust.grant', grantParams(dir))).error?.code).toBe(
      RPC_ERRORS.configError,
    );
  });
});

describe('config.get', () => {
  const SENTINELS = {
    token: 'tok-SENTINEL-0123456789abcdef',
    envName: 'SENTINEL_ENV_NAME',
    protectedPath: '/sentinel-protected-path',
    relayPath: '/sentinel-relay-path',
    relayUser: 'sentinel-user',
  };

  function configWithSentinels(): void {
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDir(), 'cli.toml'),
      `route = "my/route"
approval = "auto-edit"
language = "ja"

[paths]
protected = ["${SENTINELS.protectedPath}"]

[shell]
env_passthrough = ["${SENTINELS.envName}"]

[context]
window_tokens = 64000
summarizer_route = "cheap/summary"
`,
      { mode: 0o600 },
    );
  }

  it('config.get and trust.get are built from an allow list', async () => {
    rig = makeRig({
      discover: () =>
        Promise.resolve(
          fakeConnection({
            baseUrl: `http://${SENTINELS.relayUser}:pw@127.0.0.1:4455${SENTINELS.relayPath}?k=v#f`,
            token: SENTINELS.token,
            source: 'env',
          }),
        ),
    });
    await rig.init();
    configWithSentinels();
    const dir = project();
    putRules(dir, RULES);
    const cfg = await rig.call('config.get', {});
    const trust = await rig.call('trust.get', { cwd: dir });
    expect(cfg.ok && trust.ok).toBe(true);
    const all = text([cfg, trust, ...rig.out]);
    for (const [name, value] of Object.entries(SENTINELS)) {
      expect(all, name).not.toContain(value);
    }
    expect(all).not.toContain(rig.base);
    expect(all).not.toContain(rig.env.FRAPTO_HOME);
    expect(all).not.toContain(rig.home);
    // the key sets are pinned: a new member is a decision, not an accident
    const res = cfg.result as Record<string, Record<string, unknown>>;
    expect(Object.keys(res).sort()).toEqual(
      ['approvalMode', 'context', 'language', 'limits', 'relay', 'route'].sort(),
    );
    expect(Object.keys(res['limits']!).sort()).toEqual(
      [
        'grepDeadlineMs',
        'grepMaxFilesScanned',
        'grepMaxMatches',
        'globMaxResults',
        'maxReadBytes',
        'maxToolCallsPerTurn',
        'maxToolResultChars',
        'readDefaultLines',
        'readMaxLineChars',
        'sessionTokenBudget',
        'shellDefaultTimeoutMs',
        'shellMaxCaptureBytes',
        'shellMaxTimeoutMs',
        'streamRetryMax',
        'toolAbortGraceMs',
        'turnWallClockMs',
      ].sort(),
    );
    expect(Object.keys(res['context']!).sort()).toEqual(
      [
        'autoCompact',
        'hardRatio',
        'keepRecentTokens',
        'minGrowthTokens',
        'maxAutoPerTurn',
        'summarizerInputTokens',
        'summarizerRoute',
        'summarizerTimeoutMs',
        'summaryMaxTokens',
        'triggerRatio',
        'windowTokens',
      ].sort(),
    );
    expect(Object.keys(res['relay']!).sort()).toEqual(['connected', 'host', 'source']);
    expect(
      Object.keys((trust.result as Record<string, Record<string, unknown>>)['permissions']!).sort(),
    ).toEqual(['allowRules', 'sha256', 'state', 'summary']);
    expect(res).toMatchObject({
      route: 'my/route',
      approvalMode: 'auto-edit',
      language: 'ja',
      context: { windowTokens: 64000, summarizerRoute: 'cheap/summary' },
      // the host and port, and the place the address came from: nothing else of the address
      relay: { connected: true, source: 'env', host: '127.0.0.1:4455' },
    });
  });

  it('config.get never contains a path', async () => {
    rig = makeRig({
      discover: () =>
        Promise.resolve(fakeConnection({ baseUrl: 'http://127.0.0.1:1', token: 'tok-abcdefgh' })),
    });
    await rig.init();
    configWithSentinels();
    const r = await rig.call('config.get', {});
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'string') strings.push(v);
      else if (typeof v === 'object' && v !== null) Object.values(v).forEach(walk);
    };
    walk(r.result);
    for (const s of strings) {
      expect(s, s).not.toMatch(/^\/|^[A-Za-z]:[\\/]|\\\\|\.\.\//);
      expect(s, s).not.toContain(rig.base);
    }
  });

  it('a relay that is not there is connected:false, with no reason and no host', async () => {
    rig = makeRig({
      discover: () =>
        Promise.reject(new RelayUnavailableError('not_running', 'down at /home/x/run/relay.json')),
    });
    await rig.init();
    const r = await rig.call('config.get', {});
    expect(r.result?.['relay']).toEqual({ connected: false });
    expect(text(r)).not.toContain('/home/x');
  });

  it('a relay address that is not a plain host is not reported', async () => {
    rig = makeRig({
      discover: () =>
        Promise.resolve(fakeConnection({ baseUrl: 'not a url at all', token: 'tok-abcdefgh' })),
    });
    await rig.init();
    const r = await rig.call('config.get', {});
    expect(r.result?.['relay']).toEqual({ connected: true, source: 'file' });
  });

  it('a config file with an error is -32011 naming the key only', async () => {
    rig = makeRig({
      discover: () =>
        Promise.resolve(fakeConnection({ baseUrl: 'http://127.0.0.1:1', token: 'tok-abcdefgh' })),
    });
    await rig.init();
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(configDir(), 'cli.toml'), 'bogus_canary = 1\n', { mode: 0o600 });
    const r = await rig.call('config.get', {});
    expect(r.error).toMatchObject({ code: RPC_ERRORS.configError, data: { code: 'config_error' } });
    expect(text(r)).not.toContain(rig.base);
  });

  it('a relative directory in the environment is a config error, not a read of the project', async () => {
    rig = makeRig();
    rig.cleanup();
    // rebuild a rig whose FRAPTO_HOME is relative: nothing may be read from the current directory
    rig = makeRig();
    const bad = new (await import('./server.ts')).AppServer({
      peer: rig.peer,
      env: { FRAPTO_HOME: 'relative/dir' },
      version: '1',
      composeFor: () => Promise.reject(new Error('no')),
      limits: { maxSessions: 8, approvalTimeoutMs: 600_000 },
      redact: createRedactor([]),
    });
    await bad.handle(
      'initialize',
      { protocolVersion: 1, clientInfo: { name: 'a', version: '1' } },
      {
        id: 1,
        signal: new AbortController().signal,
      },
    );
    await expect(
      bad.handle('config.get', {}, { id: 2, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: RPC_ERRORS.configError, data: { reason: 'bad_env_dir' } });
  });

  it('a cwd that does not exist is refused here too, and a good one changes nothing', async () => {
    rig = makeRig({
      discover: () =>
        Promise.resolve(fakeConnection({ baseUrl: 'http://127.0.0.1:1', token: 'tok-abcdefgh' })),
    });
    await rig.init();
    expect((await rig.call('config.get', { cwd: join(rig.base, 'nope') })).error?.code).toBe(
      RPC_ERRORS.invalidParams,
    );
    const a = await rig.call('config.get', {});
    const b = await rig.call('config.get', { cwd: rig.workspace });
    expect(b.result).toEqual(a.result);
  });
});
