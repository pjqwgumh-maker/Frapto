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
    }
  /**
   * A provider that is new, or is another kind (`type`: the saved keys go to that vendor's default
   * host even when no address is written) or serves another category. `refs` are the secrets it
   * holds after the change, `host` the address it reaches (null: the type's own default).
   */
  | {
      kind: 'provider';
      provider: string;
      change: 'new' | 'type' | 'category';
      from: string | null;
      to: string | null;
      refs: string[];
      host: string | null;
    }
  /** Key references the provider had and no longer has (`left`: how many it keeps). */
  | { kind: 'keys'; provider: string; removed: string[]; left: number }
  /** A route that sends to other targets (in order) or is in another category. A brand-new route is not flagged: nothing that already runs reaches it unless a default or alias points to it (flagged). */
  | {
      kind: 'route';
      route: string;
      change: 'targets' | 'category';
      from: string[];
      to: string[];
    }
  /** The route a request without a route name goes to. */
  | { kind: 'default'; slot: string; from: string | null; to: string | null }
  /** A name that now points somewhere else (or is new). */
  | { kind: 'alias'; name: string; from: string | null; to: string | null };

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

/** A `#` that starts a comment: outside every kind of TOML string (multi-line ones included). */
export function hasComments(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '#') return true;
    if (c === '"' || c === "'") {
      const triple = text.startsWith(c.repeat(3), i);
      const close = triple ? c.repeat(3) : c;
      i += close.length;
      while (i < text.length) {
        if (c === '"' && text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text.startsWith(close, i)) break;
        // a single-line string ends at the end of its line (invalid TOML otherwise)
        if (!triple && text[i] === '\n') break;
        i++;
      }
      i += close.length;
      continue;
    }
    i++;
  }
  return false;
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

const text = (v: Json): string | null => (typeof v === 'string' && v !== '' ? v : null);
const strings = (v: Json): string[] =>
  Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];

function targetLabel(t: Json): string {
  if (!isObj(t)) return '?';
  const model = text(t['model']) ?? '?';
  const provider = text(t['provider']);
  const max = typeof t['max_daily_usd'] === 'number' ? ` (max $${t['max_daily_usd']}/day)` : '';
  return `${model}${provider ? ` @${provider}` : ''}${max}`;
}
const targetsOf = (r: Obj | undefined): string[] => list(r?.['targets']).map(targetLabel);

/**
 * What to look at, from the merged config against the saved one, for everything that can send a
 * saved key or a request somewhere else: a provider that is new or another type, its address, its
 * keys (taken away, or new references) and header references; a route that is new or has other
 * targets; the default routes and the aliases. Things that change neither (timeouts, budgets) are
 * not listed: the diff next to the editor shows them.
 */
function flagsOf(before: Obj, after: Obj): HandoverFlag[] {
  const old = list(before['providers']);
  const out: HandoverFlag[] = [];
  for (const p of list(after['providers'])) {
    const id = String(p['id']);
    const was = old.find((o) => o['id'] === p['id']);
    const to = originOf(p['base_url']);
    const from = was ? originOf(was['base_url']) : null;
    const type = text(p['type']);
    if (!was) {
      out.push({
        kind: 'provider',
        provider: id,
        change: 'new',
        from: null,
        to: type,
        refs: refsOf(p),
        host: to,
      });
    } else {
      if (type !== text(was['type'])) {
        out.push({
          kind: 'provider',
          provider: id,
          change: 'type',
          from: text(was['type']),
          to: type,
          refs: refsOf(p),
          host: to,
        });
      }
      if (text(p['category']) !== text(was['category'])) {
        out.push({
          kind: 'provider',
          provider: id,
          change: 'category',
          from: text(was['category']),
          to: text(p['category']),
          refs: refsOf(p),
          host: to,
        });
      }
    }
    if (to !== from) out.push({ kind: 'host', provider: id, refs: refsOf(p), from, to });
    const hadKeys = strings(was?.['keys']);
    const nowKeys = strings(p['keys']);
    const removed = hadKeys.filter((k) => !nowKeys.includes(k));
    if (removed.length > 0) {
      out.push({ kind: 'keys', provider: id, removed, left: nowKeys.length });
    }
    for (const k of nowKeys) {
      if (!hadKeys.includes(k)) {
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
  const oldRoutes = list(before['routes']);
  for (const r of list(after['routes'])) {
    const name = String(r['name']);
    const was = oldRoutes.find((o) => o['name'] === r['name']);
    if (!was) continue;
    if (canon(r['targets']) !== canon(was['targets'])) {
      out.push({
        kind: 'route',
        route: name,
        change: 'targets',
        from: targetsOf(was),
        to: targetsOf(r),
      });
    }
    const [cFrom, cTo] = [text(was['category']), text(r['category'])];
    if (cFrom !== cTo) {
      out.push({
        kind: 'route',
        route: name,
        change: 'category',
        from: cFrom === null ? [] : [cFrom],
        to: cTo === null ? [] : [cTo],
      });
    }
  }
  const pairs = (key: string): [string, Obj, Obj][] => {
    const a = isObj(after[key]) ? after[key] : {};
    const b = isObj(before[key]) ? before[key] : {};
    return Object.keys(a).map((k) => [k, a, b]);
  };
  for (const [slot, a, b] of pairs('defaults')) {
    if (text(a[slot]) !== text(b[slot])) {
      out.push({ kind: 'default', slot, from: text(b[slot]), to: text(a[slot]) });
    }
  }
  for (const [name, a, b] of pairs('aliases')) {
    if (text(a[name]) !== text(b[name])) {
      out.push({ kind: 'alias', name, from: text(b[name]), to: text(a[name]) });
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
