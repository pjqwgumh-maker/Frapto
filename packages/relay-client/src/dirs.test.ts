// SPDX-License-Identifier: Apache-2.0
// The table of relay/internal/paths/paths_test.go (TestResolveFor, TestFiles), plus the edges the Go code has
// but the Go test does not name.
import { describe, expect, it } from 'vitest';
import { dirFile, resolveDirs } from './dirs';

type Env = Record<string, string | undefined>;

describe('resolveDirs matches relay/internal/paths', () => {
  const cases: {
    name: string;
    platform: NodeJS.Platform;
    env: Env;
    home: string;
    config: string;
    data: string;
    run: string;
  }[] = [
    {
      name: 'linux default',
      platform: 'linux',
      env: {},
      home: '/h',
      config: '/h/.config/frapto',
      data: '/h/.local/share/frapto',
      run: '/h/.local/share/frapto/run',
    },
    {
      name: 'linux runtime dir',
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: '/run/user/1' },
      home: '/h',
      config: '/h/.config/frapto',
      data: '/h/.local/share/frapto',
      run: '/run/user/1/frapto',
    },
    {
      name: 'linux xdg',
      platform: 'linux',
      env: { XDG_CONFIG_HOME: '/c', XDG_DATA_HOME: '/d' },
      home: '/h',
      config: '/c/frapto',
      data: '/d/frapto',
      run: '/d/frapto/run',
    },
    {
      name: 'darwin (XDG variables are ignored)',
      platform: 'darwin',
      env: { XDG_CONFIG_HOME: '/c', XDG_RUNTIME_DIR: '/run/user/1' },
      home: '/h',
      config: '/h/Library/Application Support/Frapto',
      data: '/h/Library/Application Support/Frapto',
      run: '/h/Library/Application Support/Frapto/run',
    },
    {
      name: 'windows',
      platform: 'win32',
      env: { APPDATA: 'C:\\A', LOCALAPPDATA: 'C:\\L' },
      home: 'C:\\U',
      config: 'C:\\A\\Frapto',
      data: 'C:\\L\\Frapto',
      run: 'C:\\L\\Frapto\\run',
    },
    {
      name: 'windows without APPDATA / LOCALAPPDATA',
      platform: 'win32',
      env: {},
      home: 'C:\\U',
      config: 'C:\\U\\AppData\\Roaming\\Frapto',
      data: 'C:\\U\\AppData\\Local\\Frapto',
      run: 'C:\\U\\AppData\\Local\\Frapto\\run',
    },
    {
      name: 'frapto home linux',
      platform: 'linux',
      env: { FRAPTO_HOME: '/x' },
      home: '/h',
      config: '/x/config',
      data: '/x/data',
      run: '/x/run',
    },
    {
      name: 'frapto home darwin',
      platform: 'darwin',
      env: { FRAPTO_HOME: '/x' },
      home: '/h',
      config: '/x/config',
      data: '/x/data',
      run: '/x/run',
    },
    {
      name: 'frapto home windows',
      platform: 'win32',
      env: { FRAPTO_HOME: 'C:\\x' },
      home: 'C:\\U',
      config: 'C:\\x\\config',
      data: 'C:\\x\\data',
      run: 'C:\\x\\run',
    },
    {
      name: 'frapto home wins over XDG and APPDATA',
      platform: 'linux',
      env: { FRAPTO_HOME: '/x', XDG_RUNTIME_DIR: '/r', XDG_DATA_HOME: '/d' },
      home: '/h',
      config: '/x/config',
      data: '/x/data',
      run: '/x/run',
    },
    {
      name: 'empty variables count as unset (Go reads them with os.Getenv)',
      platform: 'linux',
      env: { FRAPTO_HOME: '', XDG_CONFIG_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '' },
      home: '/h',
      config: '/h/.config/frapto',
      data: '/h/.local/share/frapto',
      run: '/h/.local/share/frapto/run',
    },
    {
      name: 'undefined variables count as unset',
      platform: 'linux',
      env: { FRAPTO_HOME: undefined, XDG_RUNTIME_DIR: undefined },
      home: '/h',
      config: '/h/.config/frapto',
      data: '/h/.local/share/frapto',
      run: '/h/.local/share/frapto/run',
    },
    {
      name: 'other unix-likes take the linux branch (Go: default case)',
      platform: 'freebsd',
      env: {},
      home: '/h',
      config: '/h/.config/frapto',
      data: '/h/.local/share/frapto',
      run: '/h/.local/share/frapto/run',
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(resolveDirs(c.env, c.platform, c.home)).toEqual({
        config: c.config,
        data: c.data,
        run: c.run,
      });
    });
  }
});

describe('dirFile (Dirs.DiscoveryFile and friends)', () => {
  it('joins with the separator of the target platform', () => {
    const l = resolveDirs({}, 'linux', '/h');
    expect(dirFile(l.run, 'relay.json', 'linux')).toBe('/h/.local/share/frapto/run/relay.json');
    expect(dirFile(l.config, 'config.toml', 'linux')).toBe('/h/.config/frapto/config.toml');
    const w = resolveDirs({ APPDATA: 'C:\\A', LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\U');
    expect(dirFile(w.run, 'relay.lock', 'win32')).toBe('C:\\L\\Frapto\\run\\relay.lock');
    expect(dirFile(w.config, 'config.toml', 'win32')).toBe('C:\\A\\Frapto\\config.toml');
  });
});
