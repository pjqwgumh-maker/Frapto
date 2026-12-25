// SPDX-License-Identifier: Apache-2.0
import type { EditorMode } from './tomlCheck';

/** `providers[0].keys[1]` -> ['providers', 0, 'keys', 1]. null when it is not a document position. */
function segments(path: string): (string | number)[] | null {
  if (path === '' || /^patch\[/.test(path)) return null;
  const out: (string | number)[] = [];
  for (const part of path.split('.')) {
    const m = /^([^[\]]+)((?:\[\d+\])*)$/.exec(part);
    if (!m) return null;
    out.push(m[1] as string);
    for (const i of (m[2] ?? '').matchAll(/\[(\d+)\]/g)) out.push(Number(i[1]));
  }
  return out;
}

const key = (segs: (string | number)[]) =>
  segs
    .map((s) => (typeof s === 'number' ? `[${s}]` : `.${s}`))
    .join('')
    .replace(/^\./, '');

/** line (1-based) of each document position that TOML text spells out as a header or a key. */
function tomlIndex(text: string): Map<string, number> {
  const map = new Map<string, number>();
  const counters = new Map<string, number>();
  let table: (string | number)[] = [];
  const lines = text.split('\n');
  const put = (k: string, line: number) => {
    if (!map.has(k)) map.set(k, line);
  };
  const keyParts = (s: string) =>
    [...s.matchAll(/"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+)/g)].map(
      (m) => (m[1] ?? m[2] ?? m[3]) as string,
    );
  lines.forEach((raw, idx) => {
    const line = idx + 1;
    const s = raw.trim();
    const arr = /^\[\[\s*([^\]]+?)\s*\]\]/.exec(s);
    const tab = /^\[\s*([^\]]+?)\s*\]/.exec(s);
    if (arr || tab) {
      const names = keyParts((arr?.[1] ?? tab?.[1]) as string);
      const segs: (string | number)[] = [];
      names.forEach((n, i) => {
        segs.push(n);
        const here = key(segs);
        const last = i === names.length - 1;
        if (arr && last) {
          const c = counters.get(here) ?? 0;
          counters.set(here, c + 1);
          segs.push(c);
        } else if (counters.has(here)) {
          // A parent that is an array of tables: the latest entry.
          segs.push((counters.get(here) as number) - 1);
        }
      });
      // Counters of everything below a re-opened parent start again.
      if (arr) {
        const base = key(segs.slice(0, -1));
        for (const k of [...counters.keys()]) if (k.startsWith(`${base}.`)) counters.delete(k);
      }
      table = segs;
      put(key(segs), line);
      return;
    }
    const kv =
      /^((?:"[^"]*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=/.exec(
        s,
      );
    if (kv) put(key([...table, ...keyParts(kv[1] as string)]), line);
  });
  return map;
}

/** line (1-based) of each position in JSON text, by a walk of the value tree. */
function jsonIndex(text: string): Map<string, number> {
  const map = new Map<string, number>();
  let i = 0;
  let line = 1;
  // Every step moves forward and the total is capped, so no text can stall the walk.
  let budget = text.length * 4 + 64;
  const adv = () => {
    if (--budget < 0) throw new Error('budget');
    if (text[i] === '\n') line++;
    i++;
  };
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i] as string)) adv();
  };
  const str = (): string => {
    const start = i;
    adv();
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\') adv();
      adv();
    }
    adv();
    try {
      return JSON.parse(text.slice(start, i)) as string;
    } catch {
      return '';
    }
  };
  const value = (path: (string | number)[]): void => {
    ws();
    const c = text[i];
    if (path.length > 0 && !map.has(key(path))) map.set(key(path), line);
    if (c === '{') {
      adv();
      ws();
      while (i < text.length && text[i] !== '}') {
        const before = i;
        ws();
        const k = str();
        ws();
        adv(); // :
        value([...path, k]);
        ws();
        if (text[i] === ',') adv();
        ws();
        if (i === before) adv();
      }
      adv();
    } else if (c === '[') {
      adv();
      ws();
      let n = 0;
      while (i < text.length && text[i] !== ']') {
        const before = i;
        value([...path, n++]);
        ws();
        if (text[i] === ',') adv();
        ws();
        if (i === before) adv();
      }
      adv();
    } else if (c === '"') str();
    else while (i < text.length && !',}] \t\n\r'.includes(text[i] as string)) adv();
  };
  try {
    value([]);
  } catch {
    // A text that stops making sense keeps what was indexed so far.
  }
  return map;
}

/**
 * The 1-based line a server problem's `path` points at, in the text being
 * edited. Best effort: when the exact position is not spelled out (an entry of
 * an inline array) the closest place that is, or undefined.
 */
export function lineForPath(text: string, mode: EditorMode, path: string): number | undefined {
  const segs = segments(path);
  if (!segs) return undefined;
  const index = mode === 'toml' ? tomlIndex(text) : jsonIndex(text);
  for (let n = segs.length; n > 0; n--) {
    const hit = index.get(key(segs.slice(0, n)));
    if (hit !== undefined) return hit;
  }
  return undefined;
}
