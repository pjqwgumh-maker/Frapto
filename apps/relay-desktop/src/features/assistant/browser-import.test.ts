// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

describe('@frapto/agent-core/browser in the desktop app', () => {
  it('resolves under jsdom and works', async () => {
    const core = await import('@frapto/agent-core/browser');
    const redact = core.createRedactor([]);
    redact.add({ reveal: () => 'frl_0123456789abcdefghij' });
    expect(redact('x frl_0123456789abcdefghij y')).not.toContain('frl_0123456789');
    expect(core.wrapToolResult('t', 'i', 'body', true, 'abc')).toContain('status=error');
  });

  it('bundles for the browser with no node builtins or Buffer in the output', async () => {
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        minify: false,
        target: 'es2022',
        lib: {
          entry: createRequire(import.meta.url).resolve('@frapto/agent-core/browser'),
          formats: ['es'],
          fileName: 'x',
        },
      },
    });
    const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) =>
      'output' in r ? r.output : [],
    );
    const code = outputs.map((o) => ('code' in o ? o.code : '')).join('\n');
    expect(code.length).toBeGreaterThan(1000);
    expect(code).not.toMatch(/node:/);
    expect(code).not.toContain('__vite-browser-external');
    expect(code).not.toMatch(/\bBuffer\s*[.(]/);
    expect(code).not.toMatch(/\bprocess\.(env|platform|versions)/);
  }, 60_000);
});
