// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

function cssFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const p = join(dir, e);
    if (e === 'node_modules' || e === 'dist') return [];
    return statSync(p).isDirectory() ? cssFiles(p) : p.endsWith('.css') ? [p] : [];
  });
}

describe('bundled fonts', () => {
  it('references no remote URL in any CSS', () => {
    const files = [...cssFiles(here), ...cssFiles(join(here, '../../../apps/relay-desktop/src'))];
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/https?:\/\//i);
      expect(text, f).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/);
      expect(text, f).not.toMatch(/@import\s+url\(/i);
    }
  });

  it('imports both variable fonts from the bundled packages and defines the two families', () => {
    const fonts = readFileSync(join(here, 'fonts.css'), 'utf8');
    expect(fonts).toContain("@import '@fontsource-variable/schibsted-grotesk/wght.css'");
    expect(fonts).toContain("@import '@fontsource-variable/martian-mono/wght.css'");
    expect(fonts).toMatch(/--font-ui:[^;]*Schibsted Grotesk Variable/);
    expect(fonts).toMatch(/--font-mono:[^;]*Martian Mono Variable/);
  });
});
