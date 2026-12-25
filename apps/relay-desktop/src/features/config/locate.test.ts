// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { lineForPath } from './locate';

const toml = `version = 1

[[providers]]
id = "groq"
keys = ["keychain:a", "keychain:b"]

[[providers]]
id = "gemini"

[[routes]]
name = "main"
targets = [{ model = "groq/x" }]

[[routes]]
name = "fast"

[[routes.targets]]
model = "gemini/y"

[defaults]
chat = "main"
`;

describe('lineForPath (TOML)', () => {
  const at = (p: string) => lineForPath(toml, 'toml', p);
  it('finds array-of-table entries and their keys', () => {
    expect(at('providers[0]')).toBe(3);
    expect(at('providers[1]')).toBe(7);
    expect(at('providers[1].id')).toBe(8);
    expect(at('routes[1].name')).toBe(15);
  });
  it('falls back to the key that holds an inline array', () => {
    expect(at('providers[0].keys[1]')).toBe(5);
    expect(at('routes[0].targets[0].model')).toBe(12);
  });
  it('finds sub-tables of an array entry', () => {
    expect(at('routes[1].targets[0].model')).toBe(18);
  });
  it('finds plain tables and top-level keys', () => {
    expect(at('defaults.chat')).toBe(21);
    expect(at('version')).toBe(1);
  });
  it('uses the closest place that exists, or nothing', () => {
    expect(at('providers[5].id')).toBeUndefined();
    expect(at('server.listen')).toBeUndefined();
    expect(at('')).toBeUndefined();
    expect(at('patch[2]')).toBeUndefined();
  });
});

describe('lineForPath (JSON)', () => {
  const json = `{
  "version": 1,
  "providers": [
    { "id": "groq", "keys": ["keychain:a"] },
    {
      "id": "gemini"
    }
  ],
  "defaults": { "chat": "main" }
}`;
  const at = (p: string) => lineForPath(json, 'json', p);
  it('finds keys and array entries', () => {
    expect(at('version')).toBe(2);
    expect(at('providers[0]')).toBe(4);
    expect(at('providers[1].id')).toBe(6);
    expect(at('defaults.chat')).toBe(9);
    expect(at('providers[0].keys[0]')).toBe(4);
  });
  it('is undefined for a path that is not there', () => {
    expect(at('nothing.here')).toBeUndefined();
  });
});

describe('lineForPath on text that is not (yet) valid', () => {
  const doc = JSON.stringify(
    {
      version: 1,
      providers: [{ id: 'groq', keys: ['keychain:a', 'env:B'] }, { id: 'g' }],
      routes: [{ name: 'main', targets: [] }],
    },
    null,
    2,
  );
  const paths = ['providers[0].name', 'providers[1].id', 'routes[0].targets[2]', 'x[9].y'];
  /** A text that makes the walk stall would hang the run; the budget turns that into a result. */
  const timed = (text: string, mode: 'toml' | 'json', p: string) => {
    const t0 = performance.now();
    lineForPath(text, mode, p);
    expect(performance.now() - t0).toBeLessThan(500);
  };

  it('does not hang on the broken texts a user passes through while typing', () => {
    for (const bad of [
      '{"providers":[}',
      '{"providers":[,]}',
      '[}',
      '{"a":}',
      '{"a" 1}',
      '{"a":[1,,2}',
      '{',
      '[',
      '{"a":"b',
      '{"a":{"b":[}}',
      ']]]]',
      '}}}}',
    ]) {
      for (const p of paths) timed(bad, 'json', p);
    }
  });

  it('survives every prefix of a valid document and unbalanced edits of it', () => {
    for (let n = 0; n <= doc.length; n += 3) {
      for (const p of paths) timed(doc.slice(0, n), 'json', p);
    }
    for (const swap of ['}', ']', ',', ':', '"']) {
      for (let n = 0; n < doc.length; n += 7) {
        const text = doc.slice(0, n) + swap + doc.slice(n + 1);
        timed(text, 'json', 'providers[0].keys[1]');
      }
    }
  });

  it('survives random edits (seeded)', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const junk = '{}[],:"\\ \n1a';
    for (let k = 0; k < 400; k++) {
      let t = doc;
      for (let e = 0; e < 3; e++) {
        const at = Math.floor(rnd() * t.length);
        t =
          t.slice(0, at) +
          junk[Math.floor(rnd() * junk.length)] +
          t.slice(at + Math.floor(rnd() * 3));
      }
      timed(t, 'json', 'providers[1].id');
    }
  });

  it('TOML with broken lines is safe too', () => {
    for (let n = 0; n <= 120; n += 5)
      timed(
        '[[providers]\nid = "a\nkeys = [\n[[routes]]'.slice(0, n),
        'toml',
        'providers[0].keys[1]',
      );
  });

  it('a path left over from older text is answered, never thrown', () => {
    expect(lineForPath('', 'json', 'providers[0].id')).toBeUndefined();
    expect(lineForPath('{}', 'json', 'providers[0].id')).toBeUndefined();
    expect(lineForPath('version = 1', 'toml', 'providers[0].id')).toBeUndefined();
  });
});
