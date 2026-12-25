// SPDX-License-Identifier: Apache-2.0
//
// The directory rules of relay/internal/paths/paths.go (ResolveFor), branch for
// branch. The Go code is frozen; if it changes, this file and dirs.test.ts
// (which copies paths_test.go's table) change with it.

export interface Dirs {
  config: string;
  data: string;
  run: string;
}

type Env = Record<string, string | undefined>;

/** Go reads variables with os.Getenv, so "" and unset are the same thing. */
const get = (env: Env, key: string): string => env[key] ?? '';

/**
 * Per-OS Frapto directories. Strings are built with the separator of the
 * target platform (a backslash for `win32`), as in Go, so every platform's
 * rules can be tested on any host. Like Go's, a relative `FRAPTO_HOME` is not
 * rejected here: callers that read a file from `run` check that it is absolute.
 */
export function resolveDirs(env: Env, platform: NodeJS.Platform, home: string): Dirs {
  const sep = platform === 'win32' ? '\\' : '/';
  const j = (...parts: string[]): string => parts.join(sep);

  const frapto = get(env, 'FRAPTO_HOME');
  if (frapto !== '') {
    return { config: j(frapto, 'config'), data: j(frapto, 'data'), run: j(frapto, 'run') };
  }
  switch (platform) {
    case 'win32': {
      const appData = get(env, 'APPDATA') || j(home, 'AppData', 'Roaming');
      const local = get(env, 'LOCALAPPDATA') || j(home, 'AppData', 'Local');
      const data = j(local, 'Frapto');
      return { config: j(appData, 'Frapto'), data, run: j(data, 'run') };
    }
    case 'darwin': {
      const config = j(home, 'Library', 'Application Support', 'Frapto');
      return { config, data: config, run: j(config, 'run') };
    }
    default: {
      const cfg = get(env, 'XDG_CONFIG_HOME') || j(home, '.config');
      const data = get(env, 'XDG_DATA_HOME') || j(home, '.local', 'share');
      const dataDir = j(data, 'frapto');
      const rt = get(env, 'XDG_RUNTIME_DIR');
      return {
        config: j(cfg, 'frapto'),
        data: dataDir,
        run: rt !== '' ? j(rt, 'frapto') : j(dataDir, 'run'),
      };
    }
  }
}

/** `Dirs.join`: a file in one of the directories, with the platform's separator. */
export function dirFile(dir: string, name: string, platform: NodeJS.Platform): string {
  return dir + (platform === 'win32' ? '\\' : '/') + name;
}
