// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { jsonToProposal, tomlToJsonText, tomlToProposal } from './tomlCheck';

describe('tomlToProposal', () => {
  it('converts valid TOML', () => {
    const r = tomlToProposal('version = 1\n[[routes]]\nname = "main"\ntargets = []\n');
    expect(r).toEqual({
      ok: true,
      config: { version: 1, routes: [{ name: 'main', targets: [] }] },
    });
  });

  it('reports line and column for a syntax error', () => {
    const r = tomlToProposal('version = 1\nname = nope\n');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.line).toBe(2);
      expect(r.column).toBeGreaterThan(0);
    }
  });

  it('keeps durations as strings', () => {
    const r = tomlToProposal('[server]\ntimeout = "30s"\nretry = "1m30s"\n');
    expect(r).toMatchObject({
      ok: true,
      config: { server: { timeout: '30s', retry: '1m30s' } },
    });
  });

  it('empty input is a clear error', () => {
    for (const text of ['', '   \n\t\n']) {
      const r = tomlToProposal(text);
      expect(r).toMatchObject({ ok: false, message: 'empty' });
    }
  });

  it('never repeats the typed text in the message', () => {
    const secret = 'sk-live-SECRET-0123456789abcdef';
    const r = tomlToProposal(`keys = [${secret}]\n`);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });

  it('turns dates into plain strings so the proposal is JSON', () => {
    const r = tomlToProposal('when = 1979-05-27T07:32:00Z\n');
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(typeof (r.config as Record<string, unknown>)['when']).toBe('string');
  });
});

describe('jsonToProposal', () => {
  it('accepts an object', () => {
    expect(jsonToProposal('{"version":1}')).toEqual({ ok: true, config: { version: 1 } });
  });
  it('rejects an empty text, a non-object and a syntax error without echoing the text', () => {
    expect(jsonToProposal('  ')).toMatchObject({ ok: false, message: 'empty' });
    expect(jsonToProposal('[1]')).toMatchObject({ ok: false, message: 'not_object' });
    const r = jsonToProposal('{\n  "keys": [sk-live-SECRET-0123456789]\n}');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.line).toBe(2);
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });
});

describe('tomlToJsonText', () => {
  it('formats the document as indented JSON', () => {
    const r = tomlToJsonText('version = 1\n');
    expect(r).toEqual({ ok: true, text: '{\n  "version": 1\n}\n' });
  });
  it('fails on a syntax error', () => {
    expect(tomlToJsonText('a = ').ok).toBe(false);
  });
});

describe('tomlToProposal: numbers and reasons', () => {
  it('names an integer beyond 2^53 as such, with its line, instead of a bare "syntax"', () => {
    const r = tomlToProposal('version = 1\nbig = 9007199254740993\n');
    expect(r).toMatchObject({ ok: false, message: 'integer_range', line: 2 });
  });
  it('gives the parser reasons as codes, which the screen words in its own language', () => {
    expect(tomlToProposal('this is not toml')).toMatchObject({ ok: false, message: 'illegal_key' });
    expect(tomlToProposal('a = "x')).toMatchObject({ ok: false, message: 'unfinished_string' });
    expect(tomlToProposal('a = 1\na = 2')).toMatchObject({ ok: false, message: 'redefined' });
  });
});
