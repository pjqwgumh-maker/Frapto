// SPDX-License-Identifier: Apache-2.0
//
// The environment of a command the model runs. An ALLOW LIST: only what a build tool needs to find its way
// around is inherited; everything else (the relay token, provider keys, cloud credentials, `SSH_AUTH_SOCK`,
// proxy settings that may carry a password, `LD_PRELOAD`, `NODE_OPTIONS`, ...) is simply not copied.
//
// `policy.passthrough` (`[shell] env_passthrough` in `cli.toml`) names more variables to copy, EXACTLY by
// name (no patterns). A name that looks like a secret (TOKEN, SECRET, PASSWORD, API_KEY, CREDENTIAL) is copied
// when it is listed: that is the person's explicit choice. `FRAPTO_*` is never copied, whatever is listed: it
// holds the relay token and the CLI's own wiring, and no command has a reason to see it.
//
// What the shell can still do is stated plainly: it runs with the user's rights and `HOME`, so it can read
// `relay.json`, `~/.ssh` and the like. The permission engine asks before such a command runs; the
// sandbox (`[sandbox] mode` of cli.toml, shell/sandbox.ts) is what stops it, when it is on and available: it hides
// `~/.ssh` and the like and makes everything outside the workspace read-only. With the sandbox off (the default)
// nothing here limits what the command can reach.
//
// Also set here, so a program does not wait for a person or fill the model's context with decoration:
// `TERM=dumb`, `NO_COLOR=1`, `GIT_TERMINAL_PROMPT=0`, `PAGER=cat` and a UTF-8 locale when the inherited one is not.
// `PATH` loses its empty and relative entries (a `.` or an empty entry would run `./git` from the project the
// model is working on, which may be somebody else's repository).

import type { ChildEnvPolicy } from '../types.js';

export type { ChildEnvPolicy };

const BASE_NAMES = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'COMSPEC',
  'PWD',
  'NODE_ENV',
  'CI',
]);

/** Windows needs more to find its own tools. UNVERIFIED (nothing here has run on Windows). */
const WINDOWS_NAMES = [
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMDATA',
  'SYSTEMDRIVE',
  'WINDIR',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'OS',
  'ALLUSERSPROFILE',
  'COMPUTERNAME',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
];

/**
 * The locale categories C and glibc define, by name. NOT a `LC_*` pattern: `LC_` is a convention people use to
 * smuggle variables through `ssh SendEnv LC_*`, and `LC_MY_TOKEN` must not pass on the strength of a prefix.
 */
const LOCALE_NAMES = [
  'LC_ALL',
  'LC_CTYPE',
  'LC_NUMERIC',
  'LC_TIME',
  'LC_COLLATE',
  'LC_MONETARY',
  'LC_MESSAGES',
  'LC_PAPER',
  'LC_NAME',
  'LC_ADDRESS',
  'LC_TELEPHONE',
  'LC_MEASUREMENT',
  'LC_IDENTIFICATION',
];

const FRAPTO_PREFIX = /^FRAPTO_/i;
const DEFAULT_PATH = '/usr/local/bin:/usr/bin:/bin';

function safePath(path: string | undefined, platform: NodeJS.Platform): string | undefined {
  if (path === undefined) return undefined;
  if (platform === 'win32') {
    // only absolute entries (a drive letter or a UNC share); a relative one would resolve in the project
    const kept = path.split(';').filter((e) => /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(e));
    return kept.length > 0 ? kept.join(';') : undefined;
  }
  const kept = path.split(':').filter((e) => e.startsWith('/'));
  return kept.length > 0 ? kept.join(':') : DEFAULT_PATH;
}

function isUtf8Locale(v: string | undefined): boolean {
  return v !== undefined && /utf-?8/i.test(v);
}

/**
 * The environment for a command. `parent` is not modified. `platform` is a test seam.
 */
export function buildChildEnv(
  parent: NodeJS.ProcessEnv,
  policy: ChildEnvPolicy,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const windows = platform === 'win32';
  // Windows names are case-insensitive: compare upper-cased, keep the spelling the parent used.
  const key = (n: string): string => (windows ? n.toUpperCase() : n);
  const allowed = new Set<string>();
  for (const n of BASE_NAMES) allowed.add(n);
  for (const n of LOCALE_NAMES) allowed.add(n);
  if (windows) for (const n of WINDOWS_NAMES) allowed.add(n);
  const explicit = new Set<string>();
  for (const n of policy.passthrough) {
    if (typeof n !== 'string' || n === '' || /[=\0*?\s]/.test(n) || FRAPTO_PREFIX.test(n)) continue;
    explicit.add(key(n));
  }

  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(parent)) {
    if (
      value === undefined ||
      value.includes('\0') ||
      name.includes('\0') ||
      name.includes('=') ||
      name === ''
    ) {
      continue;
    }
    if (FRAPTO_PREFIX.test(name)) continue;
    const k = key(name);
    if (allowed.has(k) || explicit.has(k)) {
      out[name] = value;
    }
  }

  const pathName = Object.keys(out).find((n) => key(n) === 'PATH');
  if (pathName !== undefined) {
    const p = safePath(out[pathName], platform);
    if (p === undefined) delete out[pathName];
    else out[pathName] = p;
  }

  // The name as the parent spelled it (Windows names are case-insensitive: `Term` and `TERM` are one variable).
  const spelled = (name: string): string | undefined =>
    Object.keys(out).find((n) => key(n) === key(name));
  const put = (name: string, value: string): void => {
    const had = spelled(name);
    if (had !== undefined && had !== name) delete out[had];
    out[name] = value;
  };
  const drop = (name: string): void => {
    const had = spelled(name);
    if (had !== undefined) delete out[had];
  };

  // Quiet, non-interactive defaults, unless the person passed the same name through on purpose.
  const setDefault = (name: string, value: string): void => {
    const had = spelled(name);
    if (!explicit.has(key(name)) || had === undefined) put(name, value);
  };
  setDefault('TERM', 'dumb');
  setDefault('NO_COLOR', '1');
  setDefault('GIT_TERMINAL_PROMPT', '0');
  setDefault('PAGER', 'cat');

  // UTF-8 output: the locale that decides the character set is LC_ALL, else LC_CTYPE, else LANG.
  const value = (name: string): string | undefined => {
    const had = spelled(name);
    return had === undefined ? undefined : out[had];
  };
  const effective = value('LC_ALL') || value('LC_CTYPE') || value('LANG');
  if (!isUtf8Locale(effective)) {
    drop('LC_ALL');
    drop('LC_CTYPE');
    put('LANG', platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8');
  }
  return out;
}
