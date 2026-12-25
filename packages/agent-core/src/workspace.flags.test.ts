// SPDX-License-Identifier: Apache-2.0
// exec_config / shell_startup: places where a write is a code-execution write.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveDirs } from '@frapto/relay-client';
import { Workspace } from './workspace.js';

let base: string;
let proj: string;
let home: string;
let fh: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-fl-')));
  proj = join(base, 'proj');
  home = join(base, 'home');
  fh = join(base, 'fh');
  for (const d of [proj, home, fh]) mkdirSync(d);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const open = (root = proj) =>
  Workspace.open(root, {
    dirs: resolveDirs({ FRAPTO_HOME: fh }, process.platform, home),
    home,
  });
async function flagsOf(ws: Workspace, p: string) {
  const v = await ws.resolve(p, 'write');
  if (!v.ok) throw new Error(`refused: ${v.message}`);
  return v.flags;
}

describe('exec_config: project files that make something run later', () => {
  it.each([
    '.husky/pre-commit',
    '.husky',
    '.envrc',
    'sub/.envrc',
    '.vscode/tasks.json',
    '.vscode/launch.json',
    '.vscode/settings.json',
    '.cargo/config.toml',
    '.cargo/config',
    '.yarnrc.yml',
    '.yarnrc',
    '.npmrc',
    'pkg/.npmrc',
    '.pnpmfile.cjs',
    '.pre-commit-config.yaml',
    '.mise.toml',
    '.frapto/permissions.toml',
    '.frapto/anything/else',
    '.frapto',
    '.github/workflows/ci.yml',
    '.github/workflows/deep/x.yml',
    'x.git/hooks/pre-receive',
    'vendor/y.git/config',
    '.HUSKY/pre-commit',
    '.Github/Workflows/ci.yml',
  ])('%s is exec_config', async (p) => {
    expect(await flagsOf(await open(), p)).toEqual(['exec_config']);
  });

  it.each([
    'package.json',
    'Makefile',
    'src/index.ts',
    '.github/ISSUE_TEMPLATE/bug.md',
    '.github/CODEOWNERS',
    '.vscode/extensions.json',
    '.huskyrc-notes',
    'huskyx/pre-commit',
    '.envrc.md',
    'workflows/ci.yml',
    'cargo/config.toml',
    'a.gitx/hooks/x',
    'x.git',
  ])(
    '%s is not flagged (package.json and Makefile are a documented, unflagged limit)',
    async (p) => {
      expect(await flagsOf(await open(), p)).toEqual([]);
    },
  );

  it('.git stays git_internal and is not exec_config; combined flags keep their order', async () => {
    const ws = await open();
    expect(await flagsOf(ws, '.git/hooks/pre-commit')).toEqual(['git_internal']);
    expect(await flagsOf(ws, '../outside/.husky/x')).toEqual(['outside_workspace', 'exec_config']);
    expect(await flagsOf(ws, '.git/.npmrc')).toEqual(['git_internal', 'exec_config']);
  });

  it('is judged on what a symlink resolves to', async () => {
    const { symlinkSync } = await import('node:fs');
    mkdirSync(join(proj, '.husky'));
    symlinkSync('.husky/pre-commit', join(proj, 'harmless.txt'));
    expect(await flagsOf(await open(), 'harmless.txt')).toEqual(['exec_config']);
  });

  it('characters git ignores in a name do not hide .git (HFS+/NTFS-style spellings)', async () => {
    const ws = await open();
    expect(await flagsOf(ws, '.g\u200cit/config')).toEqual(['git_internal']);
    expect(await flagsOf(ws, '.\ufeffgit/hooks/x')).toEqual(['git_internal']);
  });
});

describe('shell_startup: HOME dotfiles that run at the next login or the next git call', () => {
  it.each([
    '.bashrc',
    '.bash_profile',
    '.profile',
    '.zshrc',
    '.zshenv',
    '.zprofile',
    '.gitconfig',
    '.bash_aliases',
    '.tmux.conf',
    '.config/fish/config.fish',
    '.config/git/config',
    '.config/autostart/x.desktop',
    '.config/systemd/user/x.service',
    '.config/environment.d/50-x.conf',
    '.local/bin/ls',
    'Library/LaunchAgents/x.plist',
    '.BASHRC',
  ])('with the workspace at HOME, %s is shell_startup', async (p) => {
    expect(await flagsOf(await open(home), p)).toEqual(['shell_startup']);
  });

  it('other HOME files and project paths are not', async () => {
    const ws = await open(home);
    for (const p of [
      'project/.bashrc',
      'notes.txt',
      '.config/other/x',
      '.local/share/x',
      'bin/x',
    ]) {
      expect(await flagsOf(ws, p), p).toEqual([]);
    }
    expect(await flagsOf(await open(), '.bashrc')).toEqual([]);
  });

  it('is set also when the path is reached from a workspace that merely contains HOME', async () => {
    const ws = await open(base);
    expect(await flagsOf(ws, 'home/.zshrc')).toEqual(['shell_startup']);
    expect(await flagsOf(ws, join(home, '.config', 'autostart', 'a.desktop'))).toEqual([
      'shell_startup',
    ]);
  });

  it('is judged on what a symlink resolves to', async () => {
    const { symlinkSync } = await import('node:fs');
    symlinkSync(join(home, '.bashrc'), join(proj, 'rc.txt'));
    expect(await flagsOf(await open(), 'rc.txt')).toEqual([
      'outside_workspace',
      'symlink_escape',
      'shell_startup',
    ]);
  });
});
