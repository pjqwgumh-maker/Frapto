// SPDX-License-Identifier: Apache-2.0
import type { AssistantSafeKey, Schemas } from '@frapto/api-client';
import { createDisplay, type Redactor } from '@frapto/agent-core/browser';

/**
 * What the relay told us, as the context pack takes it. The pack reads fields by name
 * (an allowlist); anything else on these objects is never looked at, so a field the relay
 * adds later, or a body that was put there by mistake, cannot reach the model.
 */
export interface AssistantData {
  /** The config file's text, or null when it could not be read. */
  configToml: string | null;
  routes: Schemas['Route'][];
  providers: Schemas['ProviderView'][];
  /** Keys with or without `masked` / `ref`: the pack drops both either way. */
  keys: (Schemas['Key'] | AssistantSafeKey)[];
  health: Schemas['HealthDeep'] | null;
  /** Newest first, as the relay lists them. */
  logs: Schemas['RequestLog'][];
  /** One log row in full (for the log scope). */
  log?: Schemas['RequestLog'] | null;
  /** A dry-run of one route (for the route scope). */
  simulation?: Schemas['SimulateResponse'] | null;
}

export type Rec = Record<string, unknown>;

export function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Own property read that never reaches the prototype chain. */
export function own(o: unknown, k: string): unknown {
  return isRec(o) && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
}

/** An array read that never throws: anything else is an empty list. */
export function list(v: unknown, max: number): unknown[] {
  if (!Array.isArray(v)) return [];
  const out: unknown[] = [];
  for (let i = 0; i < v.length && out.length < max; i++) out.push(v[i]);
  return out;
}

export function arrayLength(v: unknown): number {
  return Array.isArray(v) ? v.length : 0;
}

/** Own keys of a plain object, sorted, at most `max`. */
export function sortedKeys(v: unknown, max: number): { keys: string[]; more: number } {
  if (!isRec(v)) return { keys: [], more: 0 };
  const all = Object.keys(v).sort();
  return { keys: all.slice(0, max), more: Math.max(0, all.length - max) };
}

export function num(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : '?';
}

export function flag(v: unknown): string {
  return v === true ? 'yes' : v === false ? 'no' : '?';
}

const MARK = '[redacted]';
/**
 * A JSON web token anywhere in the text. The shared redactor does not mask one that
 * follows `-` or `_` (`name-eyJ...`), and a peer controls the characters before it.
 */
export const JWT_ANYWHERE = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const marks = (s: string): number => s.split(MARK).length - 1;

export interface Cleaner {
  /**
   * One line of text from a peer (a name, a message, a model id): control, bidi and
   * invisible characters gone (sanitise first), secrets masked (then redact), line breaks
   * folded to spaces, cut to `max` characters. Non-strings give ''.
   */
  text(v: unknown, max?: number): string;
  /** How many secrets `text` masked so far. */
  redactions(): number;
}

export function createCleaner(redact: Redactor): Cleaner {
  const display = createDisplay(redact);
  let n = 0;
  return {
    text(v, max = 160) {
      const s =
        typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
      if (s === '') return '';
      const shown = display.render(s).replace(JWT_ANYWHERE, MARK);
      n += Math.max(0, marks(shown) - marks(s));
      const one = shown.replace(/[\r\n\t]+/g, ' ').trim();
      const cps = Array.from(one.length > max * 4 ? one.slice(0, max * 4) : one);
      return cps.length > max ? cps.slice(0, max).join('') + '…' : cps.join('');
    },
    redactions: () => n,
  };
}
