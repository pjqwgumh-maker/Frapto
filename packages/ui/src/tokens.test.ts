// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, 'tokens.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function block(selector: string): Record<string, string> {
  const start = css.indexOf(selector + ' {');
  if (start < 0) throw new Error(`no block ${selector}`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

const light = block(':root');
const dark = block(":root[data-theme='dark']");
const system = block(":root:not([data-theme='light']):not([data-theme='dark'])");

function luminance(hex: string): number {
  const c = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const colorTokens = [
  'bg',
  'panel',
  'ink',
  'ink-muted',
  'line',
  'control-border',
  'brass',
  'lamp-green',
  'lamp-red',
  'cord-blue',
  'on-ink',
  'on-lamp-red',
  'operator',
];

// [foreground, background, minimum ratio]: 4.5 for text, 3 for UI parts (shapes, borders, focus).
const pairs: [string, string, number][] = [
  ['ink', 'bg', 4.5],
  ['ink', 'panel', 4.5],
  ['ink-muted', 'bg', 4.5],
  ['ink-muted', 'panel', 4.5],
  ['on-ink', 'ink', 4.5],
  ['on-lamp-red', 'lamp-red', 4.5],
  ['lamp-red', 'bg', 4.5],
  ['lamp-red', 'panel', 4.5],
  ['cord-blue', 'bg', 4.5],
  ['cord-blue', 'panel', 4.5],
  ['brass', 'bg', 3],
  ['brass', 'panel', 3],
  ['lamp-green', 'bg', 3],
  ['lamp-green', 'panel', 3],
  ['control-border', 'bg', 3],
  ['control-border', 'panel', 3],
  ['operator', 'panel', 4.5],
  ['operator', 'bg', 4.5],
];

describe('tokens.css', () => {
  it('defines every token in both light and dark', () => {
    for (const t of colorTokens) {
      expect(light[t], `light --${t}`).toMatch(/^#[0-9a-f]{6}$/i);
      expect(dark[t], `dark --${t}`).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(Object.keys(dark).sort()).toEqual(Object.keys(system).sort());
    // the theme-independent scale lives only in :root
    expect(light['radius']).toBe('3px');
  });

  it('follows the OS in system mode with the same values as dark', () => {
    for (const t of colorTokens) expect(system[t], `system --${t}`).toBe(dark[t]);
  });

  it('keeps the design-plan hex values where they already satisfy the ratios', () => {
    expect(light['bg']).toBe('#e8ecea');
    expect(light['panel']).toBe('#f5f7f5');
    expect(light['ink']).toBe('#1d2326');
    expect(dark['bg']).toBe('#1d2326');
    expect(dark['ink']).toBe('#e8ecea');
    expect(light['cord-blue']).toBe('#3c5ba9');
  });

  it.each([
    ['light', light],
    ['dark', dark],
  ] as const)('text and background pairs meet their ratio in %s', (_name, theme) => {
    for (const [fg, bg, min] of pairs) {
      const ratio = contrast(theme[fg]!, theme[bg]!);
      expect(
        ratio,
        `${fg} on ${bg} (${theme[fg]} / ${theme[bg]}) = ${ratio.toFixed(2)}`,
      ).toBeGreaterThanOrEqual(min);
    }
  });

  it.each([
    ['light', light],
    ['dark', dark],
  ] as const)('a resting (faded) cord keeps 3:1 on both grounds in %s', (_n, theme) => {
    const a = parseFloat(light['resting-opacity']!);
    const mix = (fg: string, bg: string) =>
      '#' +
      [1, 3, 5]
        .map((i) => {
          const f = parseInt(fg.slice(i, i + 2), 16);
          const b = parseInt(bg.slice(i, i + 2), 16);
          return Math.round(f * a + b * (1 - a))
            .toString(16)
            .padStart(2, '0');
        })
        .join('');
    for (const ground of ['bg', 'panel']) {
      const r = contrast(mix(theme['cord-blue']!, theme[ground]!), theme[ground]!);
      expect(r, `resting cord on ${ground} = ${r.toFixed(2)}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('uses the 12/14/16/20/28 scale and 14px/1.6 body', () => {
    for (const [name, px] of [
      ['fs-xs', '12px'],
      ['fs-sm', '14px'],
      ['fs-base', '16px'],
      ['fs-lg', '20px'],
      ['fs-xl', '28px'],
    ] as const)
      expect(light[name]).toBe(px);
    expect(light['leading-body']).toBe('1.6');
  });

  it('operator ink on panel is at least 4.5:1 in light and dark', () => {
    expect(contrast(light['operator']!, light['panel']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark['operator']!, dark['panel']!)).toBeGreaterThanOrEqual(4.5);
  });

  it('defines the slip edge once, independent of the theme', () => {
    expect(light['slip-edge']).toContain('var(--operator)');
    expect(dark['slip-edge']).toBeUndefined();
  });
});

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__shots__' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(css|tsx?)$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== 'tokens.css')
      out.push(p);
  }
  return out;
}

describe("operator ink is the model's colour only", () => {
  const roots = [here, join(here, '..', '..', '..', 'apps', 'relay-desktop', 'src')];
  const files = roots.flatMap((r) => sources(r));

  it('scans a meaningful set of files', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('--operator and --slip-edge are referenced only by .fr-slip and .fr-provenance rules', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      if (!/--(operator|slip-edge)\b/.test(text)) continue;
      if (!f.endsWith('.css')) {
        offenders.push(`${f}: not a stylesheet`);
        continue;
      }
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/--(operator|slip-edge)\b/.test(m[2]!)) continue;
        const selectors = m[1]!.split(',').map((s) => s.trim());
        for (const s of selectors)
          if (!/^(?:\.fr-slip|\.fr-provenance)\b/.test(s.replace(/^@media[^{]*/, '').trim()))
            offenders.push(`${f}: ${s}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('tokens.css only defines the two tokens: no rule or @theme alias hands them out', () => {
    const lines = css.split('\n').filter((l) => /--(operator|slip-edge)\b/.test(l));
    for (const l of lines)
      expect(l.trim(), l).toMatch(/^--(operator|slip-edge)\s*:\s*(#[0-9a-f]{6}|color-mix\(.*\));/i);
    // and `var(--operator)` appears there once, inside the slip-edge definition
    expect(css.match(/var\(--operator\)/g)?.length ?? 0).toBe(1);
  });

  it('the two operator hex values are not copied anywhere outside tokens.css', () => {
    const hexes = [light['operator']!, dark['operator']!].map((h) => h.toLowerCase());
    const offenders = files.filter((f) => {
      const text = readFileSync(f, 'utf8').toLowerCase();
      return hexes.some((h) => text.includes(h));
    });
    expect(offenders).toEqual([]);
  });

  it('the slip outline stands out from the ground it lies on (edge/ground, not text)', () => {
    const comp = readFileSync(join(here, 'components.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const rule = comp.match(/\.fr-slip \{[^}]*\}/)![0];
    const m = rule.match(
      /\n\s*border: 1px solid color-mix\(in srgb, var\(--operator\) (\d+)%, var\(--(\w+)\)\);/,
    );
    expect(m, 'the slip border is a mix of --operator and a token').not.toBeNull();
    const mix = (a: string, pct: number, b: string) =>
      '#' +
      [1, 3, 5]
        .map((i) => {
          const x = parseInt(a.slice(i, i + 2), 16);
          const y = parseInt(b.slice(i, i + 2), 16);
          return Math.round((x * pct + y * (100 - pct)) / 100)
            .toString(16)
            .padStart(2, '0');
        })
        .join('');
    for (const theme of [light, dark]) {
      const edge = mix(theme['operator']!, Number(m![1]), theme[m![2]!]!);
      expect(contrast(edge, theme['bg']!)).toBeGreaterThanOrEqual(3);
      expect(contrast(edge, theme['panel']!)).toBeGreaterThanOrEqual(3);
    }
  });
});
