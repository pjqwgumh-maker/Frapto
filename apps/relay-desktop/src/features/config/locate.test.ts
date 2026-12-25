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
