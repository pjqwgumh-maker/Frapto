// SPDX-License-Identifier: Apache-2.0
import { stringify } from 'smol-toml';
import { checkProposal, type ProposalReject } from '../assistant/reply/proposal';
import { tomlToProposal } from './tomlCheck';

/**
 * Turning a model's proposal into the text of a config editor draft. Nothing here writes anything:
 * the result is text, the flags say what a person should look at before saving it, and the save
 * stays the editor's own (diff, then `PUT /config` with If-Match).
 *
 * A proposal is a fragment laid over the saved config: objects are merged key by key, providers are
 * matched by `id` and routes by `name` (a fragment with one provider does not remove the others),
 * and every other list or value is replaced as a whole. Nothing can be deleted this way except what
 * a replaced list leaves out (a route's targets); that is on purpose.
 */

export type HandoverFlag =
  /** A provider's address is a different destination. `refs` are the secrets that will be sent there. */
  | {
      kind: 'host';
      provider: string;
      refs: string[];
      /** The origin it was, or null (a new provider, or the provider's own default). */
      from: string | null;
      /** The origin it becomes, or null (the provider's own default). */
      to: string | null;
    }
  /** A secret reference the provider did not have, or a header that now reads a different one. */
  | {
      kind: 'ref';
      provider: string;
      where: 'keys' | 'headers';
      name?: string;
      ref: string;
      change: 'new' | 'changed';
      host: string | null;
    };

export interface HandoverPlan {
  ok: true;
  /** The whole text for the editor. */
  text: string;
  flags: HandoverFlag[];
  /** The saved file had comments and this text does not keep them. */
  dropsComments: boolean;
}

export type HandoverRefusal =
  | { ok: false; reason: 'rejected'; why: ProposalReject }
  | { ok: false; reason: 'current_unreadable' | 'cannot_merge' | 'no_change' };

type Json = unknown;
type Obj = Record<string, Json>;
const isObj = (v: Json): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const POISON = new Set(['__proto__', 'constructor', 'prototype']);
/** The lists that are merged by a name, and the field that names an item. */
const LISTS: Record<string, string> = { providers: 'id', routes: 'name' };
const REF = /^(?:keychain|env|file):/;

class CannotMerge extends Error {}

function canon(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'undefined';
}

/** Objects merge key by key; anything else (a list, a value) is replaced by the fragment's. */
function deep(cur: Json, frag: Json): Json {
  if (!isObj(cur) || !isObj(frag)) return frag;
  const out: Obj = {};
  for (const k of Object.keys(cur)) out[k] = cur[k];
  for (const k of Object.keys(frag)) {
    if (POISON.has(k)) throw new CannotMerge();
    out[k] = k in cur ? deep(cur[k], frag[k]) : frag[k];
  }
  return out;
}

/** Items of `frag` laid over the items of `cur` with the same name; new ones go last. */
function upsert(cur: Json, frag: Json, key: string): Json[] {
  if (!Array.isArray(frag) || (cur !== undefined && !Array.isArray(cur))) throw new CannotMerge();
  const out: Json[] = [...((cur as Json[] | undefined) ?? [])];
  const seen = new Set<string>();
  for (const item of frag) {
    const id = isObj(item) ? item[key] : undefined;
    if (!isObj(item) || typeof id !== 'string' || id === '' || seen.has(id))
      throw new CannotMerge();
    seen.add(id);
    const at = out.findIndex((o) => isObj(o) && o[key] === id);
    if (at >= 0) out[at] = deep(out[at], item);
    else out.push(item);
  }
  return out;
}

function applyFragment(cur: Obj, frag: Obj): Obj {
  const out: Obj = {};
  for (const k of Object.keys(cur)) out[k] = cur[k];
  for (const k of Object.keys(frag)) {
    if (POISON.has(k)) throw new CannotMerge();
    const idKey = LISTS[k];
    if (idKey !== undefined) out[k] = upsert(cur[k], frag[k], idKey);
    else out[k] = k in cur ? deep(cur[k], frag[k]) : frag[k];
  }
  return out;
}

/** Does the fragment only add things the file does not have at all? Then the file can stay as it is. */
function onlyAdds(cur: Obj, frag: Obj): boolean {
  return Object.keys(frag).every((k) => {
    const idKey = LISTS[k];
    if (idKey === undefined) return !(k in cur);
    const have = new Set(
      (Array.isArray(cur[k]) ? (cur[k] as Json[]) : []).map((o) =>
        isObj(o) ? o[idKey] : undefined,
      ),
    );
    const items = Array.isArray(frag[k]) ? (frag[k] as Json[]) : [];
    return items.every((o) => isObj(o) && !have.has(o[idKey]));
  });
}

/** A `#` outside a quoted string on some line. */
export function hasComments(text: string): boolean {
  return text.split('\n').some((line) => {
    const bare = line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '');
    return bare.includes('#');
  });
}

/** The destination of an address: scheme, host and port. Null for "no address" (the provider's default). */
function originOf(v: Json): string | null {
  if (typeof v !== 'string' || v.trim() === '') return null;
  try {
    return new URL(v).origin;
  } catch {
    return v.trim().toLowerCase();
  }
}

const list = (v: Json): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const refsOf = (p: Obj | undefined): string[] => {
  if (!p) return [];
  const keys = Array.isArray(p['keys'])
    ? p['keys'].filter((k): k is string => typeof k === 'string')
    : [];
  const headers = isObj(p['headers']) ? p['headers'] : {};
  const hdr = Object.keys(headers)
    .map((h) => headers[h])
    .filter((v): v is string => typeof v === 'string' && REF.test(v));
  return [...keys, ...hdr];
};

function flagsOf(before: Obj, after: Obj): HandoverFlag[] {
  const old = list(before['providers']);
  const out: HandoverFlag[] = [];
  for (const p of list(after['providers'])) {
    const id = String(p['id']);
    const was = old.find((o) => o['id'] === p['id']);
    const to = originOf(p['base_url']);
    const from = was ? originOf(was['base_url']) : null;
    if (to !== from) out.push({ kind: 'host', provider: id, refs: refsOf(p), from, to });
    const hadKeys = new Set(Array.isArray(was?.['keys']) ? (was['keys'] as Json[]) : []);
    for (const k of Array.isArray(p['keys']) ? p['keys'] : []) {
      if (typeof k === 'string' && !hadKeys.has(k)) {
        out.push({ kind: 'ref', provider: id, where: 'keys', ref: k, change: 'new', host: to });
      }
    }
    const hdrNow = isObj(p['headers']) ? p['headers'] : {};
    const hdrWas = isObj(was?.['headers']) ? was['headers'] : {};
    for (const name of Object.keys(hdrNow)) {
      const v = hdrNow[name];
      if (typeof v !== 'string' || !REF.test(v) || hdrWas[name] === v) continue;
      out.push({
        kind: 'ref',
        provider: id,
        where: 'headers',
        name,
        ref: v,
        change: name in hdrWas ? 'changed' : 'new',
        host: to,
      });
    }
  }
  return out;
}

/**
 * The editor text a proposal becomes, and what to look at in it. `current` is the saved config file.
 * Refuses (with a reason, never a piece of either text) when the proposal is not acceptable as such,
 * when the saved file cannot be read, when the two cannot be merged, or when nothing would change.
 */
export function planHandover(current: string, proposal: string): HandoverPlan | HandoverRefusal {
  const verdict = checkProposal(proposal);
  if (!verdict.ok) return { ok: false, reason: 'rejected', why: verdict.reason };
  const cur = tomlToProposal(current);
  const frag = tomlToProposal(proposal);
  if (!cur.ok) return { ok: false, reason: 'current_unreadable' };
  if (!frag.ok) return { ok: false, reason: 'rejected', why: 'not_toml' };
  const base = cur.config as unknown as Obj;
  let merged: Obj;
  try {
    merged = applyFragment(base, frag.config as unknown as Obj);
  } catch (e) {
    if (e instanceof CannotMerge) return { ok: false, reason: 'cannot_merge' };
    throw e;
  }
  if (canon(merged) === canon(base)) return { ok: false, reason: 'no_change' };

  let text: string | null = null;
  if (onlyAdds(base, frag.config as unknown as Obj)) {
    // The file as it is, with the new tables after it: comments and order stay.
    const appended = `${current}${current.endsWith('\n') ? '' : '\n'}\n${stringify(frag.config)}`;
    const back = tomlToProposal(appended);
    if (back.ok && canon(back.config) === canon(merged)) text = appended;
  }
  let dropsComments = false;
  if (text === null) {
    text = stringify(merged);
    const back = tomlToProposal(text);
    if (!back.ok || canon(back.config) !== canon(merged))
      return { ok: false, reason: 'cannot_merge' };
    dropsComments = hasComments(current);
  }
  return { ok: true, text, flags: flagsOf(base, merged), dropsComments };
}
