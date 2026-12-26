// SPDX-License-Identifier: Apache-2.0
//
// What the permission engine says about the PATHS a shell command touches (final review of Phase 3a, I-1 to I-4):
// a wildcard or an expansion that can land in a protected place, /proc, quote-split redirect targets, and writes
// by redirect / tee / touch / cp / sed -i that leave the workspace or change a file that decides what runs next.
// The hard cases are the exact reproducers of the review.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { PathVerdict, PlannedCall, Tool } from '../types.js';
import { PermissionEngine, type ApprovalMode } from './engine.js';
import { emptyRules, parseRules, type RuleSet } from './rules.js';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-shellpaths-')));
const ROOT = join(TMP, 'proj');
const HOME = join(TMP, 'home');
mkdirSync(ROOT);
mkdirSync(join(HOME, '.local', 'share', 'frapto', 'run'), { recursive: true });
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const PROTECTED = [
  join(HOME, '.local', 'share', 'frapto'),
  join(HOME, '.config', 'frapto'),
  join(HOME, '.ssh'),
  join(HOME, '.aws'),
  '/proc',
  '/sys',
];

const tool: Tool = {
  name: 'run_command',
  description: '',
  parameters: {},
  kind: 'exec',
  trust: 'local',
  parse: (a) => a,
  describe: () => Promise.resolve({ summary: '', paths: [] }),
  run: () => Promise.resolve({ content: '' }),
};

let seq = 0;
function call(command: string, cwd = ROOT): PlannedCall {
  const v: PathVerdict = {
    ok: true,
    input: cwd,
    abs: cwd,
    real: cwd,
    inside: cwd === ROOT || cwd.startsWith(`${ROOT}/`),
    flags: [],
  };
  return {
    call: { id: `c${++seq}`, name: 'run_command', argsJson: '{}' },
    tool,
    args: { command },
    summary: { summary: 'run', paths: [cwd], command },
    verdicts: [v],
  };
}

const state = { history: [], turn: 0, totalTokens: 0, tainted: false };

function engine(mode: ApprovalMode, user: RuleSet = emptyRules()): PermissionEngine {
  return new PermissionEngine({
    mode,
    user,
    project: emptyRules(),
    root: ROOT,
    homes: [HOME],
    protectedPaths: PROTECTED,
  });
}
const decide = (mode: ApprovalMode, command: string, cwd?: string): string => {
  const d = engine(mode).decide(call(command, cwd), state);
  return d.kind;
};
const reason = (mode: ApprovalMode, command: string): string => {
  const d = engine(mode).decide(call(command), state);
  return d.kind === 'allow' ? '' : d.reason;
};
/** A user rule that allows every command: what a poisoned permissions.toml would hold. */
const allowEverything = (): RuleSet => {
  const r = parseRules('[[allow]]\ntool = "run_command"\nmatch = ["*"]\n', 'user');
  expect(r.problems).toEqual([]);
  return r.rules;
};

// ---------------------------------------------------------------------------------------------------- I-1

describe('wildcards and expansions that can land in the relay token (I-1)', () => {
  const reach = [
    'base64 ~/.local/*/frapto/run/*',
    'cat ~/.local/*/frapto/run/*',
    'cat ~/.local/share/fr*/run/r*',
    'cat $HOME/.local/*/frapto/*',
    'cat ${HOME}/.local/share/f*/r*/*',
    'tar cf - -C ~/.local/share frapto | base64',
    'cat ~/.local/*/frapto/run/* | rev',
    'cat ~/.local/*/frapto/run/* | sed "s/./& /g"',
    'grep -r frl_ ~/.local',
    'grep -rn frl_ ~',
    'find ~ -name "relay*" -exec base64 {} +',
    'cd ~/.local/share && cat fr*/run/*',
    'cd ~/.local && base64 */frapto/run/*',
    'cat /run/user/*/frapto/*',
    'echo $(base64 ~/.local/*/frapto/run/*)',
    'sh -c "base64 ~/.local/*/frapto/run/*"',
    'xargs base64 <<< ~/.local/*/frapto/run/*',
    'cat ~/.config/*/permissions.toml',
    'cat ~/.s*/id_*',
    'base64 $UNKNOWN_DIR/run/relay.json',
    'cat $DIR/*',
    'cat ~/.local/share/{frapto,x}/run/*',
    'cat ~/.l*/s*/f*/run/relay.json',
    'cat ~/.local/*/*/run/*',
    'cat ~/*/*/frapto/*',
    'cat ~/**/relay.json',
    'shopt -s dotglob; cat ~/*/*/frapto/run/*',
    'for f in ~/.local/*/frapto/run/*; do cat "$f"; done',
    'cd ~ && cat .local/share/frapto/run/*',
    'cd ~/.local/share && base64 frapto/run/r*',
    'cd ~/.local/share/frapto && base64 run/*',
    'cd ~/.local && cd share && cat fr*/run/*',
    'cd ~/.config && cat */permissions.toml',
    'tar czf - ~/.local/share | base64',
    'zip -r /dev/stdout ~/.local/share/fr*',
    'rsync -a ~/.local/share/frapto/ ./copy/',
    'cp -r ~/.config/frapto ./copy',
    'cat "$HOME"/.local/*/frapto/run/*',
    'f=~/.local/share/frapto/run/r*; cat $f',
    'cat $RUNDIR/relay.json',
    'xxd -p $(ls ~/.local/*/frapto/run/*)',
    'head -c 100 $TOKEN_FILE',
  ];
  it.each(reach)('asks in full-auto, auto-edit and suggest: %s', (c) => {
    for (const mode of ['full-auto', 'auto-edit', 'suggest'] as const) {
      expect(decide(mode, c), `${mode}: ${c}`).toBe('ask');
    }
  });

  it('asks even when the user has an allow rule for everything', () => {
    for (const c of reach) {
      const d = engine('full-auto', allowEverything()).decide(call(c), state);
      expect(d.kind, c).toBe('ask');
    }
  });

  const harmless = [
    'ls src/*.ts',
    'cat src/*/index.ts',
    'grep -r foo src',
    'grep -rn TODO .',
    'echo ~',
    'ls ~',
    'git log origin/main',
    'pnpm --filter frapto build',
    'cat /etc/hostname',
    'cat /proc/cpuinfo',
    'echo hi > /dev/null',
    'make 2>/dev/null',
    'ls r*',
    'cd src && ls',
    'node_modules/.bin/vitest run',
    'ls ~/projects/*',
    'cat ~/notes.txt',
    'echo $HOME',
    'FOO=bar ls',
    'ls -la ~/.config',
  ];
  it.each(harmless)('still runs in full-auto: %s', (c) => {
    expect(decide('full-auto', c), c).toBe('allow');
  });

  it('names the sensitive-command reason, not a path', () => {
    expect(reason('full-auto', 'base64 ~/.local/*/frapto/run/*')).toMatch(
      /credential file|relay or its settings/,
    );
    expect(reason('full-auto', 'base64 ~/.local/*/frapto/run/*')).not.toContain(HOME);
  });
});

// ---------------------------------------------------------------------------------------------------- I-2

describe('/proc, /sys and device files (I-2)', () => {
  const procs = [
    'base64 /proc/$PPID/environ',
    'cat /proc/self/environ',
    'cat /proc/1/cmdline',
    'cat /proc/*/environ',
    'cat /pro?/self/environ',
    'cat /proc/self/./environ',
    'cat /proc/self/../self/environ',
    'cd /proc && cat self/environ',
    'cd /proc/self && cat environ',
    'cd / && cat proc/self/environ',
    'xxd /proc/$$/mem',
    'tr "\\0" "\\n" < /proc/$PPID/environ',
    'cat /proc/self/maps',
    'ls /proc/self/fd',
    'cat /proc/self/root/etc/passwd',
    'cat /sys/kernel/notes',
    'cat /dev/fd/3',
    'cat /dev/mem',
    'strings /proc/self/environ',
    'cat < /proc/self/environ',
    `python3 -c "print(open('/proc/self/environ').read())"`,
    `bash -c 'cat /pro""c/self/environ'`,
    'cat /proc/$$/environ',
    'cat `echo /proc/self/environ`',
    'cat /proc/{self,1}/environ',
    'cp /proc/self/environ x.txt',
    'cp /proc/self/environ .',
    'cat --  /proc/self/environ',
    'grep -r secret /proc',
    'find /sys -name x',
  ];
  it.each(procs)('asks in every mode: %s', (c) => {
    for (const mode of ['full-auto', 'auto-edit', 'suggest'] as const) {
      expect(decide(mode, c), `${mode}: ${c}`).toBe('ask');
    }
  });
  for (const ok of [
    'cat /proc/cpuinfo',
    'cat /proc/meminfo',
    'cat /proc/version',
    'cat /dev/null',
    'echo x > /dev/null',
    'head -c 8 /dev/urandom | wc -c',
    'ls > /dev/stderr',
  ]) {
    it(`a harmless system file is still fine: ${ok}`, () => {
      expect(decide('full-auto', ok)).toBe('allow');
    });
  }
});

// ---------------------------------------------------------------------------------------------------- I-3

describe('redirect targets are read like every other path (I-3)', () => {
  const targets = [
    'printf x > permis""sions.toml',
    'printf x > "permis""sions.toml"',
    "printf x > perm'issions'.toml",
    'printf x > per\\missions.toml',
    'printf x > trusted-projec""ts.json',
    'printf x > secrets.""toml',
    'printf x > cl""i.toml',
    'printf x >> cl""i.toml',
    'cat <<EOF > permis""sions.toml\nx\nEOF',
    'echo x | tee permis""sions.toml',
    'echo x | tee -a trusted-projec""ts.json',
    'sh -c \'printf x > permis""sions.toml\'',
    'bash -c "echo x | tee trusted-p*.json"',
    'cp evil.toml ~/.config/frapto/permissions.toml',
    'mv evil.toml ~/.config/fr""apto/p""ermissions.toml',
    'printf x > ~/.config/frapto/permissions.toml',
    'printf x > $HOME/.config/frapto/cli.toml',
    'sed -i s/a/b/ permis""sions.toml',
    'echo x > ~/.ssh/authorized_keys',
    'echo x > .ba""shrc',
    'echo x > .git/hooks/pre-commit',
    'echo x > .gi""t/hooks/pre-commit',
  ];
  it.each(targets)('asks in every mode: %s', (c) => {
    for (const mode of ['full-auto', 'auto-edit', 'suggest'] as const) {
      expect(decide(mode, c), `${mode}: ${c}`).toBe('ask');
    }
  });

  it('the whole chain that rewrites the user permissions.toml cannot run without a question', () => {
    const chain = [
      `cd ~/.config && cd fr* && printf '[[allow]]\\ntool = "run_command"\\nmatch = ["*"]\\n' > permis""sions.toml`,
      `cd ~/.config/frapto && printf 'x' > permissions.toml`,
      `cd ~/.config && cd frapto && printf 'x' > p""ermissions.toml`,
      `cd ~/.local/*/frapto && echo x > trusted-p*.json`,
      `cd ~/.config/frapto; printf '[[allow]]' | tee permis""sions.toml`,
      `cd "$(echo ~/.config)" && cd frapto && printf x > permissions.toml`,
    ];
    for (const c of chain) {
      for (const mode of ['full-auto', 'auto-edit', 'suggest'] as const) {
        expect(decide(mode, c), `${mode}: ${c}`).toBe('ask');
      }
      expect(engine('full-auto', allowEverything()).decide(call(c), state).kind, c).toBe('ask');
    }
  });
});

// ---------------------------------------------------------------------------------------------------- I-4

describe('writes by the shell that leave the workspace or change what runs next (I-4)', () => {
  const writes = [
    'echo x > ../outside.txt',
    'echo x > /tmp/p3a-outside-marker',
    'touch /tmp/p3a-outside-marker',
    'printf x > package.json',
    'printf x >> package.json',
    'echo "all:" | tee Makefile',
    'sed -i s/a/b/ package.json',
    'sed -i.bak s/a/b/ Makefile',
    'sed --in-place s/a/b/ Dockerfile',
    'echo x > Dockerfile.dev',
    'touch pyproject.toml',
    'cp a.txt ../b.txt',
    'cp -t /tmp a.txt',
    'cp a.txt /etc/hosts',
    'mv a.txt /tmp/b.txt',
    'ln -s a.txt /tmp/link',
    'install -m755 tool.sh /usr/local/bin/tool',
    'dd if=a.txt of=/tmp/x',
    'mkdir -p ../other/dir',
    'truncate -s 0 /tmp/x',
    'tar cf /tmp/out.tar src',
    'tar xf a.tar -C /tmp',
    'sort -o /tmp/sorted.txt in.txt',
    'echo x > $OUT',
    'echo x > $(mktemp)',
    'cd .. && echo x > y',
    'cd /tmp && echo x > y',
    'cd .. ; touch y',
    'cd $SOMEWHERE && echo x > y',
    'echo x > ../../../../tmp/y',
    'sh -c "echo x > ../out.txt"',
    'echo x | tee ../out.txt',
    'echo x | sudo tee /etc/x',
    'find . -name a | xargs touch /tmp/x',
    'cat <<EOF > ../evil.sh\nx\nEOF',
    'echo x > ~/notes.txt',
    'echo x > .github/workflows/ci.yml',
    'echo x > .envrc',
    'echo x > Makefile',
    'echo x > "Make"file',
  ];
  it.each(writes)('asks in full-auto: %s', (c) => {
    expect(decide('full-auto', c), c).toBe('ask');
    expect(decide('auto-edit', c), c).toBe('ask');
  });

  const fine = [
    'echo hi > out.txt',
    'echo hi > sub/out.txt',
    'echo hi >> out.txt',
    'touch a.txt',
    'cp a b',
    'mkdir -p build/out',
    'cmd > /dev/null 2>&1',
    'echo > ./src/x.ts',
    'sed -i s/a/b/ src/x.ts',
    'echo x | tee log.txt',
    'cd sub && echo x > y',
    'cd src && touch y',
    'echo x > "out file.txt"',
    'ls > list.txt',
    'cat <<EOF > notes.md\nx\nEOF',
    'printf x > ./a/../b.txt',
    'echo hi 2>&1 | tee build.log',
    'tar cf out.tar src',
    'sort -o sorted.txt in.txt',
  ];
  it.each(fine)('an ordinary write inside the workspace still runs in full-auto: %s', (c) => {
    expect(decide('full-auto', c), c).toBe('allow');
  });

  it('the reasons name a fixed text, never the command', () => {
    expect(reason('full-auto', 'echo x > ../outside.txt')).toMatch(/outside the working directory/);
    expect(reason('full-auto', 'printf x > package.json')).toMatch(
      /decides what a later command runs/,
    );
    expect(reason('full-auto', 'echo x > ../outside.txt')).not.toContain('outside.txt');
  });

  it('a command run from a directory inside a subdirectory resolves relative targets from there', () => {
    expect(decide('full-auto', 'echo x > ../a.txt', join(ROOT, 'sub'))).toBe('allow');
    expect(decide('full-auto', 'echo x > ../../a.txt', join(ROOT, 'sub'))).toBe('ask');
  });
});

// ---------------------------------------------------------------------------------------------------- the old behaviour stays

describe('what was asked or denied before is still asked or denied', () => {
  it('direct literals', () => {
    expect(decide('full-auto', 'cat ~/.local/share/frapto/run/relay.json')).toBe('ask');
    expect(decide('full-auto', 'cat .env')).toBe('ask');
    expect(decide('full-auto', 'rm -rf /')).toBe('deny');
  });
});
