// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { reasonOf, type ReasonCode } from './reasons';

export type { ReasonCode };

/** A step is either tried (lit) or held back with a reason (dimmed). */
export type StepVisual = 'try' | 'skipped';

export interface ReplayStep {
  index: number;
  target: string;
  keyName?: string;
  visual: StepVisual;
  reason?: ReasonCode;
}

export interface Plan {
  steps: ReplayStep[];
  /** The first step that has no reason: where a request would really go first. */
  firstLive: number | undefined;
  /** The relay answered with no attempts at all. */
  empty: boolean;
  /** There were more attempts than `MAX_STEPS`; the rest are not shown. */
  truncated: boolean;
  /** The answer was not the documented shape. Nothing of it is used. */
  malformed: boolean;
}

/** More attempts than this (targets x keys) is not a route anyone wrote by hand. */
export const MAX_STEPS = 100;
/** The longest target or key name kept (and the longest model the simulate will ask for). */
export const MAX_NAME_CHARS = 256;

// C0 / C1 controls, line and paragraph separators, zero-width and bidi controls, BOM.
const UNSAFE_CHARS =
  '\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff';
const UNSAFE_ALL = new RegExp(`[${UNSAFE_CHARS}]`, 'g');
const UNSAFE_ANY = new RegExp(`[${UNSAFE_CHARS}]`);

/** Text with no control, zero-width or bidi character in it. */
export function isSafeText(s: string): boolean {
  return !UNSAFE_ANY.test(s);
}

/** Drops unsafe characters and cuts to `MAX_NAME_CHARS` (with an ellipsis). */
export function cleanName(s: string): string {
  const clean = s.replace(UNSAFE_ALL, '');
  if (clean.length <= MAX_NAME_CHARS) return clean;
  let cut = clean.slice(0, MAX_NAME_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1); // never leave half a pair
  return `${cut}…`;
}

const bad = (): Plan => ({
  steps: [],
  firstLive: undefined,
  empty: false,
  truncated: false,
  malformed: true,
});

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;

/**
 * The order a request would be tried in, as steps to light one after another. Pure and total: any
 * input gives a plan, and one that is not the documented shape is `malformed` (never `empty`, which
 * would read as "this route has no targets"). Only `target`, `key_name` and `reason` are read. The
 * relay's `reason` text is not kept: it becomes a `ReasonCode`. Names lose control and bidi
 * characters and are cut to a fixed length; at most `MAX_STEPS` steps are kept.
 */
export function planReplay(res: Schemas['SimulateResponse']): Plan {
  const attempts = isRec(res) ? own(res, 'attempts') : undefined;
  if (!Array.isArray(attempts)) return bad();
  const steps: ReplayStep[] = [];
  for (let i = 0; i < attempts.length && steps.length < MAX_STEPS; i++) {
    const a: unknown = attempts[i];
    if (!isRec(a)) return bad();
    const target = own(a, 'target');
    const key = own(a, 'key_name');
    const reason = own(a, 'reason');
    if (typeof target !== 'string') return bad();
    if (key !== undefined && typeof key !== 'string') return bad();
    if (reason !== undefined && typeof reason !== 'string') return bad();
    const name = cleanName(target);
    if (name === '') return bad();
    const keyName = key === undefined ? '' : cleanName(key);
    const step: ReplayStep = {
      index: steps.length,
      target: name,
      visual: reason === undefined || reason === '' ? 'try' : 'skipped',
    };
    if (keyName !== '') step.keyName = keyName;
    if (step.visual === 'skipped') step.reason = reasonOf(reason);
    steps.push(step);
  }
  const first = steps.find((s) => s.visual === 'try');
  return {
    steps,
    firstLive: first?.index,
    empty: attempts.length === 0,
    truncated: attempts.length > MAX_STEPS,
    malformed: false,
  };
}
