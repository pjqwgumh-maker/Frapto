// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { jsonPieces, tomlPieces } from './highlight';

const cut = (line: string, pieces: ReturnType<typeof tomlPieces>) =>
  pieces.map((p) => `${p.kind}:${line.slice(p.from, p.to)}`);

describe('tomlPieces', () => {
  it('cuts a key, a string and a trailing comment', () => {
    const l = 'id = "groq"  # the provider';
    expect(cut(l, tomlPieces(l))).toEqual(['key:id', 'string:"groq"', 'comment:# the provider']);
  });
  it('marks table headers and whole-line comments', () => {
    expect(cut('[[routes]]', tomlPieces('[[routes]]'))).toEqual(['table:[[routes]]']);
    expect(cut('  # note', tomlPieces('  # note'))).toEqual(['comment:# note']);
  });
  it('marks numbers, booleans and inline-table keys', () => {
    const l = 'targets = [{ model = "a/b", weight = 2, on = true }]';
    expect(cut(l, tomlPieces(l))).toEqual([
      'key:targets',
      'key:model',
      'string:"a/b"',
      'key:weight',
      'number:2',
      'key:on',
      'number:true',
    ]);
  });
  it('does not take a # inside a string for a comment', () => {
    const l = 'a = "x # y"';
    expect(cut(l, tomlPieces(l))).toEqual(['key:a', 'string:"x # y"']);
  });
});

describe('jsonPieces', () => {
  it('tells keys from string values', () => {
    const l = '  "id": "groq", "n": 3, "on": false';
    expect(cut(l, jsonPieces(l))).toEqual([
      'key:"id"',
      'string:"groq"',
      'key:"n"',
      'number:3',
      'key:"on"',
      'number:false',
    ]);
  });
});
