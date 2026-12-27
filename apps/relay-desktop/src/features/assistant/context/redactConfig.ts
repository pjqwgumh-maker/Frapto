// SPDX-License-Identifier: Apache-2.0
import { createRedactor } from '@frapto/agent-core/browser';
import { hasCredentialLiterals } from '../../config/literals';
import { JWT_ANYWHERE } from './safe';

const LINE = '[redacted line]';
const REF = /^(keychain|env|file):/;
const STRING = /"([^"]*)"|'([^']*)'/g;
const SHAPES = createRedactor([]); // no registered secrets: only the known token shapes
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,200}PRIVATE KEY/;
const PEM_END = /-----END [A-Z0-9 ]{0,200}PRIVATE KEY/;

function strings(s: string): string[] {
  return [...s.matchAll(STRING)].map((m) => m[1] ?? m[2] ?? '');
}

/** A long run of base64 or hex under any name is taken for a secret. */
function looksEncoded(v: string): boolean {
  if (/^[0-9a-fA-F]{32,}$/.test(v)) return true;
  return (
    /^[A-Za-z0-9+/]{32,}={0,2}$/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v) && /[0-9]/.test(v)
  );
}

function hasNonRef(s: string): boolean {
  return strings(s).some((v) => v !== '' && !REF.test(v));
}

/**
 * Replaces every line that holds a credential written out (instead of a
 * `keychain:` / `env:` / `file:` reference) with `[redacted line]`, before the text goes
 * anywhere near a model. Line based and conservative: a multi-line string and a private
 * key block go whole; comments are checked too (an old key in a comment is still a key).
 */
export function redactConfigText(toml: string): { text: string; redactions: number } {
  let redactions = 0;
  let pem = false;
  let multi: string | null = null;
  let inKeys = false;
  let headers = false;
  const out: string[] = [];
  const cut = (): void => {
    redactions++;
    out.push(LINE);
  };
  for (const raw of toml.split('\n')) {
    if (pem) {
      pem = !PEM_END.test(raw);
      cut();
      continue;
    }
    if (multi !== null) {
      if (raw.includes(multi)) multi = null;
      cut();
      continue;
    }
    if (PEM_BEGIN.test(raw)) {
      pem = !PEM_END.test(raw.slice(raw.search(PEM_BEGIN) + 5));
      cut();
      continue;
    }
    const line = raw.trim();
    if (SHAPES(raw) !== raw || new RegExp(JWT_ANYWHERE.source).test(raw)) {
      cut();
      continue;
    }
    if (line.startsWith('#')) {
      const body = line.replace(/^#+\s*/, '');
      if (hasCredentialLiterals(body) || strings(body).some(looksEncoded)) cut();
      else out.push(raw);
      continue;
    }
    const header = /^\[+\s*([^\]]*?)\s*\]+/.exec(line);
    if (header !== null) {
      headers = /headers/i.test(header[1] ?? '');
      inKeys = false;
      out.push(raw);
      continue;
    }
    let delim: string | null = null;
    for (const d of ['"""', "'''"]) {
      if (line.split(d).length % 2 === 0) delim = d; // an odd number of delimiters opens a string
    }
    if (delim !== null) {
      multi = delim;
      cut();
      continue;
    }
    if (inKeys || /^keys\s*=/.test(line)) {
      const part: string = inKeys ? line : line.slice(line.indexOf('=') + 1);
      const bad = hasNonRef(part);
      const rest: string = part.replace(STRING, '');
      inKeys = !rest.includes(']') && (inKeys || rest.includes('['));
      if (bad) cut();
      else out.push(raw);
      continue;
    }
    const kv = line.includes('=');
    if (
      hasCredentialLiterals(raw) ||
      strings(line).some(looksEncoded) ||
      (kv && headers && hasNonRef(line)) ||
      (/\bheaders\s*=\s*\{/.test(line) && hasNonRef(line))
    ) {
      cut();
      continue;
    }
    out.push(raw);
  }
  return { text: out.join('\n'), redactions };
}
