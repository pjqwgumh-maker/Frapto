// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { parse, TomlError } from 'smol-toml';

type Config = Schemas['Config'];

export type ProposalResult =
  | { ok: true; config: Config }
  | {
      ok: false;
      line?: number;
      column?: number;
      /** 'empty' | 'not_object' | a short reason from the parser. Never a piece of the input. */
      message: string;
    };

/**
 * TOML is read only to see that it parses and to hand the server a JSON
 * proposal for :validate / :diff. What gets saved is the raw text, so comments
 * survive. smol-toml's own message quotes the offending line, which may hold
 * a key someone pasted: only its first line (the reason) is ever kept.
 */
export function tomlToProposal(text: string): ProposalResult {
  if (text.trim() === '') return { ok: false, message: 'empty' };
  try {
    const doc = parse(text);
    // Dates become strings and the result is plain JSON data.
    return { ok: true, config: JSON.parse(JSON.stringify(doc)) as Config };
  } catch (e) {
    if (e instanceof TomlError) {
      const reason = (e.message.split('\n')[0] ?? '').replace(/^Invalid TOML document:\s*/, '');
      return { ok: false, line: e.line, column: e.column, message: reason || 'syntax' };
    }
    return { ok: false, message: 'syntax' };
  }
}

/**
 * Where JSON stops being valid. V8's own message sometimes carries no position and
 * quotes the input, so the offset comes from a small scanner of the JSON grammar.
 */
function badOffset(text: string): number {
  let i = 0;
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i] as string)) i++;
  };
  const fail = (): never => {
    throw i;
  };
  const str = () => {
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\n') fail();
      i += text[i] === '\\' ? 2 : 1;
    }
    if (text[i] !== '"') fail();
    i++;
  };
  const lit = (w: string) => {
    if (!text.startsWith(w, i)) fail();
    i += w.length;
  };
  const value = (): void => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      ws();
      if (text[i] === '}') return void i++;
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        str();
        ws();
        if (text[i] !== ':') fail();
        i++;
        value();
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') return void i++;
        fail();
      }
    } else if (c === '[') {
      i++;
      ws();
      if (text[i] === ']') return void i++;
      for (;;) {
        value();
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') return void i++;
        fail();
      }
    } else if (c === '"') str();
    else if (c === 't') lit('true');
    else if (c === 'f') lit('false');
    else if (c === 'n') lit('null');
    else {
      const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
      if (!m) fail();
      i += (m as RegExpExecArray)[0].length;
    }
  };
  try {
    value();
    ws();
    return i < text.length ? i : -1;
  } catch (at) {
    return typeof at === 'number' ? at : -1;
  }
}

function jsonPosition(text: string): { line?: number; column?: number } {
  const at = badOffset(text);
  if (at < 0) return {};
  const lines = text.slice(0, at).split('\n');
  return { line: lines.length, column: (lines[lines.length - 1] ?? '').length + 1 };
}

export function jsonToProposal(text: string): ProposalResult {
  if (text.trim() === '') return { ok: false, message: 'empty' };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, message: 'syntax', ...jsonPosition(text) };
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return { ok: false, message: 'not_object' };
  }
  return { ok: true, config: v as Config };
}

/** TOML to indented JSON for the mode switch. JSON never goes back to TOML. */
export function tomlToJsonText(
  text: string,
): { ok: true; text: string } | Extract<ProposalResult, { ok: false }> {
  const r = tomlToProposal(text);
  if (!r.ok) return r;
  return { ok: true, text: `${JSON.stringify(r.config, null, 2)}\n` };
}

export type EditorMode = 'toml' | 'json';
