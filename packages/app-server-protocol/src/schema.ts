// SPDX-License-Identifier: Apache-2.0
// A small schema DSL: ONE definition gives the TypeScript type (`Infer`), the run-time check (`validate`) and the
// JSON Schema document (`toJsonSchema`), so the three cannot drift apart. No dependency, no Node module: it runs in the
// browser (Frapto Desktop) as well as in the server.
//
// What `validate` is for: checking what a PEER PROCESS sent. So it is written to be hostile-input safe:
//   - it never throws, whatever it is given (cycles, getters, Proxies, huge arrays, class instances, sparse arrays ...);
//   - it reads every property ONCE (own data descriptors; no getter ever runs) and returns a plain COPY, so a value that
//     changes between the check and the use cannot get past it;
//   - it never recurses on the input beyond MAX_JSON_DEPTH levels, and never visits more than MAX_VALUE_NODES values;
//   - the issues it returns name only places the SCHEMA defines (`/a/b/0`) and a code: no input value and no input key
//     name ever reaches an issue, so an issue is safe to log or show;
//   - `__proto__` and the other names every object has are ordinary data here: schemas look keys up in a Map, copies
//     are made with own-property definitions, and nothing is ever assigned through a prototype.
//
// Decisions worth knowing (each is pinned by a test):
//   - JSON has no `undefined`: a key that is present with the value `undefined` is a `type` issue, optional or not.
//     "absent", "optional", "nullable" and "undefined" are four different things.
//   - `-0` becomes `0` (JSON.stringify would write `0` anyway); NaN and Infinity are not numbers; an integer must be a
//     safe integer (a larger one has already lost precision in JSON.parse).
//   - Lengths count characters (code points), as JSON Schema does. A string with a lone surrogate is not text and is
//     refused wherever it is (values and the keys of open objects) as `type`. JSON Schema cannot say this; the emitted
//     schema is looser on exactly this point.
//   - Only plain data is accepted: arrays, and objects whose prototype is Object.prototype or null. Anything else (class
//     instances, Map, Date, functions, symbols, Proxies that lie about their prototype, accessors) is `type`.
//   - A closed object (the default) rejects unknown keys with ONE `unknown_key` issue at the object; an open one keeps
//     them (deeply copied, held as own data even when the key is `__proto__`).
//   - The pattern of `string` is a search, not a full match (as in JSON Schema): the author anchors it. A pattern is run
//     on text from a peer, so it is limited at definition time (no quantified group, back-reference or look-around, few
//     quantifiers) and the string is at most MAX_PATTERN_INPUT_CHARS long: its work is bounded.

import {
  MAX_ARRAY_ITEMS,
  MAX_PATTERN_INPUT_CHARS,
  MAX_PATTERN_QUANTIFIERS,
  MAX_JSON_DEPTH,
  MAX_SCHEMA_ISSUES,
  MAX_STRING_CHARS,
  MAX_VALUE_NODES,
} from './limits';

// ---------- the public types ----------

declare const VALUE: unique symbol;
declare const INNER: unique symbol;

export type SchemaKind =
  | 'string'
  | 'int'
  | 'number'
  | 'bool'
  | 'literal'
  | 'enum'
  | 'array'
  | 'object'
  | 'union'
  | 'nullable'
  | 'unknown';

/** An opaque, frozen handle. `T` is the type of the values it accepts; it exists only for the compiler. */
export interface Schema<out T = unknown> {
  readonly kind: SchemaKind;
  readonly [VALUE]: T;
}
/** A schema made by `s.object`: the only kind a `union` takes as a variant. */
export interface ObjectSchema<out T = unknown> extends Schema<T> {
  readonly kind: 'object';
}
/** A key that may be absent. Only an object shape takes one. */
export interface Optional<out S extends Schema = Schema> {
  readonly kind: 'optional';
  readonly [INNER]: S;
}

export type Infer<S extends Schema> = S[typeof VALUE];

export type Shape = { readonly [key: string]: Schema | Optional };

type Flat<T> = { [K in keyof T]: T[K] };
type OptionalKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends Optional ? K : never;
}[keyof S];
type RequiredKeys<S extends Shape> = Exclude<keyof S, OptionalKeys<S>>;
type ValueOf<X> = X extends Optional<infer I> ? Infer<I> : X extends Schema ? Infer<X> : never;
/** The value type of an object shape: required keys, and optional keys that may be absent (never `undefined`). */
export type ObjectOf<S extends Shape> = Flat<
  { [K in RequiredKeys<S>]: ValueOf<S[K]> } & { [K in OptionalKeys<S>]?: ValueOf<S[K]> }
>;
/** An open object may carry keys the schema does not name; their values are `unknown`. */
export type OpenExtras = { readonly [key: string]: unknown };

type UnionOf<D extends string, V extends Record<string, ObjectSchema>> = {
  [K in keyof V & string]: Flat<{ [P in D]: K } & Infer<V[K]>>;
}[keyof V & string];

export type IssueCode =
  | 'type'
  | 'missing'
  | 'unknown_key'
  | 'range'
  | 'length'
  | 'enum'
  | 'pattern'
  | 'variant'
  | 'depth';
/** `path` is built from names the SCHEMA defines and array indexes (JSON-pointer-like); never from the input. */
export interface Issue {
  path: string;
  code: IssueCode;
}
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };
export interface ValidateOptions {
  /** Tighten the budget of values one call may visit (it can never be raised above MAX_VALUE_NODES). */
  readonly maxNodes?: number;
}

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonSchema = { readonly [key: string]: JsonValue };

// ---------- the internal definition ----------

interface PropDef {
  readonly name: string;
  readonly def: Def;
  readonly optional: boolean;
}
interface ObjectDef {
  readonly kind: 'object';
  readonly props: readonly PropDef[];
  readonly byName: ReadonlyMap<string, PropDef>;
  readonly open: boolean;
}
interface ArrayDef {
  readonly kind: 'array';
  readonly item: Def;
  readonly max: number;
}
type Def =
  | {
      readonly kind: 'string';
      readonly min: number;
      readonly max: number;
      readonly pattern: RegExp | undefined;
      readonly source: string | undefined;
    }
  | { readonly kind: 'int'; readonly min: number; readonly max: number }
  | { readonly kind: 'number'; readonly min: number | undefined; readonly max: number | undefined }
  | { readonly kind: 'bool' }
  | { readonly kind: 'literal'; readonly value: string | number | boolean }
  | { readonly kind: 'enum'; readonly values: readonly string[]; readonly set: ReadonlySet<string> }
  | ArrayDef
  | ObjectDef
  | {
      readonly kind: 'union';
      readonly discriminator: string;
      readonly variants: readonly { readonly name: string; readonly def: ObjectDef }[];
      readonly byName: ReadonlyMap<string, ObjectDef>;
    }
  | { readonly kind: 'nullable'; readonly inner: Def }
  | { readonly kind: 'unknown' };

/** Handles are looked up here, never read from a field: a lookalike object is not a schema. */
const DEFS = new WeakMap<object, Def>();
const OPTIONALS = new WeakMap<object, Def>();

function defOf(x: unknown): Def | undefined {
  return typeof x === 'object' && x !== null ? DEFS.get(x) : undefined;
}
function make<T>(def: Def): Schema<T> {
  const handle = Object.freeze({ kind: def.kind }) as unknown as Schema<T>;
  DEFS.set(handle, def);
  return handle;
}

// ---------- building schemas (definition-time errors carry fixed text only: no name, no value) ----------

const bad = (text: string): never => {
  throw new TypeError(`schema: ${text}`);
};
const badRange = (text: string): never => {
  throw new RangeError(`schema: ${text}`);
};

/** A key a schema may declare: printable ASCII without space, short; never `__proto__`. */
const KEY_NAME = /^[\x21-\x7e]{1,64}$/;
function checkKeyName(name: string): void {
  if (!KEY_NAME.test(name) || name === '__proto__') {
    bad('a key name must be short printable text and not the prototype key');
  }
}

function plainRecord(x: unknown, what: string): Record<string, unknown> {
  if (typeof x !== 'object' || x === null || Array.isArray(x))
    return bad(`${what} must be a plain object`);
  const proto: unknown = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) return bad(`${what} must be a plain object`);
  return x as Record<string, unknown>;
}
function optionsOf(o: unknown): Record<string, unknown> {
  return o === undefined ? {} : plainRecord(o, 'the options');
}
function wholeNumber(v: unknown, lo: number, hi: number, what: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < lo || v > hi) {
    return badRange(`${what} must be a whole number within the allowed range`);
  }
  return v === 0 ? 0 : v;
}
function finiteNumber(v: unknown, what: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v))
    return badRange(`${what} must be a finite number`);
  return v === 0 ? 0 : v;
}
function ordered(min: number | undefined, max: number | undefined): void {
  if (min !== undefined && max !== undefined && min > max) badRange('min must not exceed max');
}
function isWellFormed(str: string): boolean {
  return scan(str, MAX_STRING_CHARS) >= 0;
}

/** Escapes and character classes, which are neither quantifiers nor groups. */
const PATTERN_ATOMS = /\\.|\[(?:[^\]\\]|\\.)*\]/g;

/**
 * A pattern is run on text from a peer, and a backtracking engine can take exponential time on the wrong one (/^(a+)+$/
 * on 30 characters is tens of seconds). So a pattern is refused unless its worst case is small: no back-reference, no
 * look-around, no quantified group, and at most MAX_PATTERN_QUANTIFIERS quantifiers (the cost is then at most
 * length^MAX_PATTERN_QUANTIFIERS, and the text is at most MAX_PATTERN_INPUT_CHARS long: see `string`).
 */
function checkPattern(source: string): void {
  const flat = source.replace(PATTERN_ATOMS, '_');
  if (/\\[1-9k]/.test(source) || /\(\?<?[=!]/.test(flat))
    bad('a pattern has no back-reference or look-around');
  if (/\)[*+?{]/.test(flat)) bad('a pattern has no quantified group');
  const quantifiers = flat.replace(/\(\?(?::|<[A-Za-z_]\w*>)/g, '(').match(/[*+?{]/g)?.length ?? 0;
  if (quantifiers > MAX_PATTERN_QUANTIFIERS)
    bad(`a pattern has at most ${MAX_PATTERN_QUANTIFIERS} quantifiers`);
}

function string(o?: { min?: number; max?: number; pattern?: RegExp }): Schema<string> {
  const opts = optionsOf(o);
  const min = wholeNumber(opts['min'], 0, MAX_STRING_CHARS, 'a string min') ?? 0;
  const givenMax = wholeNumber(opts['max'], 0, MAX_STRING_CHARS, 'a string max');
  const given = opts['pattern'];
  // a pattern only ever runs on short text: the work of a match is bounded by its length (see checkPattern)
  if (given !== undefined && givenMax !== undefined && givenMax > MAX_PATTERN_INPUT_CHARS)
    throw new RangeError(
      `a string with a pattern is at most ${MAX_PATTERN_INPUT_CHARS} characters`,
    );
  const max = givenMax ?? (given !== undefined ? MAX_PATTERN_INPUT_CHARS : MAX_STRING_CHARS);
  ordered(min, max);
  let pattern: RegExp | undefined;
  let source: string | undefined;
  if (given !== undefined) {
    // flags cannot travel in a JSON Schema, and `g` / `y` make `test` stateful: a pattern has none
    if (!(given instanceof RegExp) || given.flags !== '')
      bad('a pattern must be a RegExp without flags');
    source = (given as RegExp).source;
    checkPattern(source);
    pattern = new RegExp(source); // a private copy: later changes to the caller's RegExp do not reach the schema
  }
  return make<string>({ kind: 'string', min, max, pattern, source });
}
function int(o?: { min?: number; max?: number }): Schema<number> {
  const opts = optionsOf(o);
  const safe = [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] as const;
  const min = wholeNumber(opts['min'], safe[0], safe[1], 'an int min') ?? safe[0];
  const max = wholeNumber(opts['max'], safe[0], safe[1], 'an int max') ?? safe[1];
  ordered(min, max);
  return make<number>({ kind: 'int', min, max });
}
function number(o?: { min?: number; max?: number }): Schema<number> {
  const opts = optionsOf(o);
  const min = finiteNumber(opts['min'], 'a number min');
  const max = finiteNumber(opts['max'], 'a number max');
  ordered(min, max);
  return make<number>({ kind: 'number', min, max });
}
function bool(): Schema<boolean> {
  return make<boolean>({ kind: 'bool' });
}
function literal<const T extends string | number | boolean>(value: T): Schema<T> {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) bad('a literal number must be finite');
  } else if (typeof value === 'string') {
    if (!isWellFormed(value)) bad('a literal string must be well-formed text');
  } else if (typeof value !== 'boolean') {
    bad('a literal is a string, a number or a boolean');
  }
  return make<T>({ kind: 'literal', value: value === 0 ? (0 as T) : value });
}
function enumOf<const T extends readonly string[]>(values: T): Schema<T[number]> {
  if (!Array.isArray(values)) return bad('an enum takes an array of strings');
  if (values.length === 0 || values.length > 1024)
    badRange('an enum needs at least one value and not too many');
  const copy: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const v: unknown = values[i];
    if (typeof v !== 'string' || !isWellFormed(v)) bad('an enum value must be well-formed text');
    copy.push(v as string);
  }
  const set = new Set(copy);
  if (set.size !== copy.length) bad('an enum value appears twice');
  return make<T[number]>({ kind: 'enum', values: Object.freeze(copy), set });
}
function optional<S extends Schema>(inner: S): Optional<S> {
  const def = defOf(inner);
  if (def === undefined) return bad('optional takes a schema');
  const handle = Object.freeze({ kind: 'optional' }) as unknown as Optional<S>;
  OPTIONALS.set(handle, def);
  return handle;
}
function nullable<S extends Schema>(inner: S): Schema<Infer<S> | null> {
  const def = defOf(inner);
  if (def === undefined) return bad('nullable takes a schema');
  // `unknown` already accepts null, and nullable(nullable(x)) is nullable(x): the same handle, no ambiguous oneOf
  if (def.kind === 'unknown' || def.kind === 'nullable')
    return inner as unknown as Schema<Infer<S> | null>;
  return make<Infer<S> | null>({ kind: 'nullable', inner: def });
}
function array<S extends Schema>(item: S, o?: { max?: number }): Schema<Infer<S>[]> {
  const def = defOf(item);
  if (def === undefined) return bad('an array takes an item schema');
  const max =
    wholeNumber(optionsOf(o)['max'], 0, MAX_ARRAY_ITEMS, 'an array max') ?? MAX_ARRAY_ITEMS;
  return make<Infer<S>[]>({ kind: 'array', item: def, max });
}

function propsOf(shape: unknown): PropDef[] {
  const record = plainRecord(shape, 'a shape');
  const props: PropDef[] = [];
  for (const name of Object.keys(record)) {
    checkKeyName(name);
    const entry = Object.getOwnPropertyDescriptor(record, name)?.value as unknown;
    const inner = typeof entry === 'object' && entry !== null ? OPTIONALS.get(entry) : undefined;
    const def = inner ?? defOf(entry);
    if (def === undefined) bad('a shape member must be a schema or an optional schema');
    props.push({ name, def: def as Def, optional: inner !== undefined });
  }
  return props;
}
function objectDef(props: readonly PropDef[], open: boolean): ObjectDef {
  const byName = new Map<string, PropDef>();
  for (const p of props) byName.set(p.name, p);
  return { kind: 'object', props: Object.freeze([...props]), byName, open };
}
function object<S extends Shape>(shape: S, o?: { open?: false }): ObjectSchema<ObjectOf<S>>;
function object<S extends Shape>(
  shape: S,
  o: { open: true },
): ObjectSchema<ObjectOf<S> & OpenExtras>;
function object(shape: Shape, o?: { open?: boolean }): ObjectSchema {
  const open = optionsOf(o)['open'];
  if (open !== undefined && typeof open !== 'boolean') bad('open is true or false');
  return make<unknown>(objectDef(propsOf(shape), open === true)) as ObjectSchema;
}
function union<D extends string, V extends Record<string, ObjectSchema>>(
  discriminator: D,
  variants: V,
): Schema<UnionOf<D, V>> {
  if (typeof discriminator !== 'string') bad('the discriminator must be a string');
  checkKeyName(discriminator);
  const record = plainRecord(variants, 'the variants');
  const list: { name: string; def: ObjectDef }[] = [];
  const byName = new Map<string, ObjectDef>();
  for (const name of Object.keys(record)) {
    const def = defOf(Object.getOwnPropertyDescriptor(record, name)?.value);
    if (def === undefined || def.kind !== 'object') bad('a union variant must be an object schema');
    const variant = def as ObjectDef;
    if (variant.byName.has(discriminator))
      bad('a variant must not declare the discriminator itself');
    // the discriminator is added to every variant as a literal: the variant is chosen by it, and it is checked again
    const tagged = objectDef(
      [
        { name: discriminator, def: { kind: 'literal', value: name }, optional: false },
        ...variant.props,
      ],
      variant.open,
    );
    list.push({ name, def: tagged });
    byName.set(name, tagged);
  }
  if (list.length === 0) bad('a union needs at least one variant');
  return make<UnionOf<D, V>>({
    kind: 'union',
    discriminator,
    variants: Object.freeze(list),
    byName,
  });
}
function unknown(): Schema<unknown> {
  return make<unknown>({ kind: 'unknown' });
}

export const s = Object.freeze({
  string,
  int,
  number,
  bool,
  literal,
  enumOf,
  optional,
  nullable,
  array,
  object,
  union,
  unknown,
});

// ---------- validation ----------

interface Ctx {
  readonly issues: Issue[];
  readonly path: (string | number)[];
  nodes: number;
  maxNodes: number;
  aborted: boolean;
}

/** Marks a failed branch; the issue itself is already in `ctx.issues`. */
const BAD = Symbol('bad');
/** `readData` found no plain data property. */
const NO = Symbol('no');
/** `leaf` found a container. */
const CONTAINER = Symbol('container');
const LONG = -1;
const ILL = -2;
const MAX_PATH_CHARS = 256;
const SURROGATE = /[\ud800-\udfff]/;

function renderPath(segments: readonly (string | number)[]): string {
  let out = '';
  for (const seg of segments) {
    out +=
      '/' + (typeof seg === 'number' ? String(seg) : seg.replace(/~/g, '~0').replace(/\//g, '~1'));
    if (out.length > MAX_PATH_CHARS) return out.slice(0, MAX_PATH_CHARS - 1) + '\u2026';
  }
  return out;
}
function issue(ctx: Ctx, code: IssueCode, child?: string): void {
  if (ctx.issues.length < MAX_SCHEMA_ISSUES) {
    ctx.issues.push({
      path: renderPath(child === undefined ? ctx.path : [...ctx.path, child]),
      code,
    });
  }
  if (ctx.issues.length >= MAX_SCHEMA_ISSUES) ctx.aborted = true;
}
function fail(ctx: Ctx, code: IssueCode): typeof BAD {
  issue(ctx, code);
  return BAD;
}
/** Counts one visited value against the budget; false (with the issue recorded and the walk aborted) when it is spent. */
function tick(ctx: Ctx): boolean {
  if (++ctx.nodes <= ctx.maxNodes) return true;
  ctx.aborted = true;
  if (ctx.issues.length < MAX_SCHEMA_ISSUES) issue(ctx, 'length');
  return false;
}

/** The length of `str` in characters, LONG if it is certainly over `max`, ILL if it has a lone surrogate. */
function scan(str: string, max: number): number {
  if (str.length > 2 * max) return LONG; // a character is at most two units: no need to look at a huge string
  if (!SURROGATE.test(str)) return str.length;
  let characters = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = str.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return ILL;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return ILL;
    }
    characters++;
  }
  return characters;
}

/** One own, enumerable DATA property's value; NO for anything else (absent, accessor, hidden, or a trap that threw). */
function readData(src: object, key: PropertyKey): unknown {
  try {
    const d = Object.getOwnPropertyDescriptor(src, key);
    if (d !== undefined && d.enumerable === true && Object.hasOwn(d, 'value')) return d.value;
  } catch {
    // a Proxy trap threw: the value is not plain data
  }
  return NO;
}
function isArray(v: unknown): boolean | undefined {
  try {
    return Array.isArray(v);
  } catch {
    return undefined; // a revoked Proxy
  }
}
/** Sets an own data property. `__proto__` is defined, never assigned: assignment would change the prototype. */
function setKey(dst: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(dst, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    dst[key] = value;
  }
}

type EnteredArray = { readonly arr: true; readonly n: number };
type EnteredObject = { readonly arr: false; readonly keys: readonly (string | symbol)[] };

/** Looks at a container (depth first, then its prototype and keys); records one issue and returns null if it is not plain. */
function enter(
  v: object,
  isArr: boolean,
  depth: number,
  ctx: Ctx,
  maxItems: number,
): EnteredArray | EnteredObject | null {
  // before ANY trap can run: a container that is too deep is not looked at
  if (depth + 1 > MAX_JSON_DEPTH) return refuse(ctx, 'depth');
  try {
    const proto: unknown = Object.getPrototypeOf(v);
    if (isArr) {
      if (proto !== Array.prototype) return refuse(ctx, 'type');
      const d = Object.getOwnPropertyDescriptor(v, 'length');
      const n: unknown = d !== undefined && Object.hasOwn(d, 'value') ? d.value : undefined;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return refuse(ctx, 'type');
      if (n > maxItems) return refuse(ctx, 'length'); // before any element is read
      const keys = Reflect.ownKeys(v);
      // exactly the indexes 0..n-1 and `length`: no hole, no extra property, no symbol
      if (keys.length !== n + 1 || keys[n] !== 'length') return refuse(ctx, 'type');
      return { arr: true, n };
    }
    if (proto !== Object.prototype && proto !== null) return refuse(ctx, 'type');
    const keys = Reflect.ownKeys(v);
    if (keys.length > MAX_VALUE_NODES) return refuse(ctx, 'length');
    return { arr: false, keys };
  } catch {
    return refuse(ctx, 'type');
  }
}
function refuse(ctx: Ctx, code: IssueCode): null {
  issue(ctx, code);
  return null;
}

/** A string, number, boolean or null is returned (a number with -0 as 0); a container is CONTAINER; the rest is BAD. */
function leaf(v: unknown, ctx: Ctx): unknown {
  if (!tick(ctx)) return BAD;
  switch (typeof v) {
    case 'string': {
      const n = scan(v, MAX_STRING_CHARS);
      if (n === ILL) return fail(ctx, 'type');
      if (n === LONG) return fail(ctx, 'length');
      return v;
    }
    case 'number':
      return Number.isFinite(v) ? (v === 0 ? 0 : v) : fail(ctx, 'type');
    case 'boolean':
      return v;
    case 'object':
      return v === null ? null : CONTAINER;
    default:
      return fail(ctx, 'type'); // undefined, function, symbol, bigint
  }
}

interface Frame {
  readonly src: object;
  readonly dst: unknown[] | Record<string, unknown>;
  readonly keys: readonly (string | symbol)[] | null;
  readonly count: number;
  i: number;
}
function frameFor(v: object, depth: number, ctx: Ctx): Frame | null {
  const isArr = isArray(v);
  if (isArr === undefined) return refuse(ctx, 'type');
  const e = enter(v, isArr, depth, ctx, MAX_ARRAY_ITEMS);
  if (e === null) return null;
  return e.arr
    ? { src: v, dst: [], keys: null, count: e.n, i: 0 }
    : { src: v, dst: {}, keys: e.keys, count: e.keys.length, i: 0 };
}

/**
 * A plain deep copy of a value of any shape (for `unknown()` and for the extra keys of an open object), made WITHOUT
 * recursion so that no input can overflow the stack; limited by depth, node budget, string length and array length.
 * Any failure is one issue at the current path.
 */
function plainCopy(root: unknown, depth: number, ctx: Ctx): unknown {
  const first = leaf(root, ctx);
  if (first !== CONTAINER) return first;
  const top = frameFor(root as object, depth, ctx);
  if (top === null) return BAD;
  const stack: Frame[] = [top];
  while (stack.length > 0) {
    const f = stack[stack.length - 1]!;
    if (f.i >= f.count) {
      stack.pop();
      continue;
    }
    const idx = f.i++;
    const key: string | symbol | number = f.keys === null ? idx : f.keys[idx]!;
    if (typeof key === 'symbol') return fail(ctx, 'type');
    if (typeof key === 'string' && scan(key, MAX_STRING_CHARS) < 0) return fail(ctx, 'type'); // a lone surrogate in a key
    const raw = readData(f.src, key);
    if (raw === NO) return fail(ctx, 'type');
    const value = leaf(raw, ctx);
    if (value === BAD) return BAD;
    let stored = value;
    if (value === CONTAINER) {
      const child = frameFor(raw as object, depth + stack.length, ctx);
      if (child === null) return BAD;
      stack.push(child);
      stored = child.dst;
    }
    if (f.keys === null) (f.dst as unknown[]).push(stored);
    else setKey(f.dst as Record<string, unknown>, key as string, stored);
  }
  return top.dst;
}

function visit(def: Def, v: unknown, depth: number, ctx: Ctx): unknown {
  if (ctx.aborted) return BAD;
  if (def.kind === 'unknown') return plainCopy(v, depth, ctx); // counts its own values
  if (def.kind === 'nullable') {
    if (v === null) return tick(ctx) ? null : BAD;
    return visit(def.inner, v, depth, ctx);
  }
  if (!tick(ctx)) return BAD;
  switch (def.kind) {
    case 'string': {
      if (typeof v !== 'string') return fail(ctx, 'type');
      const n = scan(v, def.max);
      if (n === ILL) return fail(ctx, 'type');
      if (n === LONG || n > def.max || n < def.min) return fail(ctx, 'length');
      if (def.pattern !== undefined && !def.pattern.test(v)) return fail(ctx, 'pattern');
      return v;
    }
    case 'int':
      if (typeof v !== 'number' || !Number.isInteger(v)) return fail(ctx, 'type');
      if (!Number.isSafeInteger(v) || v < def.min || v > def.max) return fail(ctx, 'range');
      return v === 0 ? 0 : v;
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) return fail(ctx, 'type');
      if ((def.min !== undefined && v < def.min) || (def.max !== undefined && v > def.max)) {
        return fail(ctx, 'range');
      }
      return v === 0 ? 0 : v;
    case 'bool':
      return typeof v === 'boolean' ? v : fail(ctx, 'type');
    case 'literal':
      if (typeof v !== typeof def.value) return fail(ctx, 'type');
      if (v !== def.value) return fail(ctx, mismatchCode(v));
      return v === 0 ? 0 : v;
    case 'enum':
      if (typeof v !== 'string') return fail(ctx, 'type');
      return def.set.has(v) ? v : fail(ctx, mismatchCode(v));
    case 'array':
      return visitArray(def, v, depth, ctx);
    case 'object': {
      const e = enterObject(v, depth, ctx);
      return e === null ? BAD : walkObject(def, v as object, e, depth, ctx);
    }
    case 'union': {
      const e = enterObject(v, depth, ctx);
      if (e === null) return BAD;
      const tag = readData(v as object, def.discriminator);
      const variant = typeof tag === 'string' ? def.byName.get(tag) : undefined;
      if (variant === undefined) {
        issue(ctx, 'variant', def.discriminator);
        return BAD;
      }
      return walkObject(variant, v as object, e, depth, ctx);
    }
  }
}
/** A string that is not in a set: `type` when it is not even text (a lone surrogate), else `enum`. */
function mismatchCode(v: unknown): IssueCode {
  return typeof v === 'string' && scan(v, MAX_STRING_CHARS) === ILL ? 'type' : 'enum';
}

function visitArray(def: ArrayDef, v: unknown, depth: number, ctx: Ctx): unknown {
  if (isArray(v) !== true) return fail(ctx, 'type');
  const e = enter(v as object, true, depth, ctx, def.max);
  if (e === null || !e.arr) return BAD;
  const out: unknown[] = [];
  let failed = false;
  for (let i = 0; i < e.n && !ctx.aborted; i++) {
    const raw = readData(v as object, i);
    ctx.path.push(i);
    const r = raw === NO ? fail(ctx, 'type') : visit(def.item, raw, depth + 1, ctx);
    ctx.path.pop();
    if (r === BAD) failed = true;
    else out.push(r);
  }
  return failed ? BAD : out;
}

function enterObject(v: unknown, depth: number, ctx: Ctx): EnteredObject | null {
  if (typeof v !== 'object' || v === null || isArray(v) !== false) return refuse(ctx, 'type');
  const e = enter(v, false, depth, ctx, 0);
  return e !== null && !e.arr ? e : null;
}

function walkObject(def: ObjectDef, v: object, e: EnteredObject, depth: number, ctx: Ctx): unknown {
  const out: Record<string, unknown> = {};
  const seen = new Set<string>();
  let failed = false;
  let unknownReported = false;
  for (const key of e.keys) {
    if (ctx.aborted) break;
    if (typeof key === 'symbol') {
      issue(ctx, 'type');
      failed = true;
      continue;
    }
    const prop = def.byName.get(key);
    if (prop === undefined) {
      if (!def.open) {
        // reported once per object, naming nothing; the value is never read
        if (!unknownReported) issue(ctx, 'unknown_key');
        unknownReported = true;
        failed = true;
        continue;
      }
      if (scan(key, MAX_STRING_CHARS) < 0) {
        issue(ctx, 'type'); // a key too long or with a lone surrogate
        failed = true;
        continue;
      }
      const raw = readData(v, key);
      const copy = raw === NO ? fail(ctx, 'type') : plainCopy(raw, depth + 1, ctx);
      if (copy === BAD) failed = true;
      else setKey(out, key, copy);
      continue;
    }
    seen.add(key);
    const raw = readData(v, key);
    ctx.path.push(prop.name);
    const r = raw === NO ? fail(ctx, 'type') : visit(prop.def, raw, depth + 1, ctx);
    ctx.path.pop();
    if (r === BAD) failed = true;
    else out[prop.name] = r;
  }
  if (!ctx.aborted) {
    for (const prop of def.props) {
      if (!prop.optional && !seen.has(prop.name)) {
        issue(ctx, 'missing', prop.name);
        failed = true;
      }
    }
  }
  return failed ? BAD : out;
}

function budgetOf(options: unknown): number {
  const n: unknown =
    typeof options === 'object' && options !== null
      ? (options as ValidateOptions).maxNodes
      : undefined;
  if (typeof n !== 'number' || Number.isNaN(n)) return MAX_VALUE_NODES;
  return Math.min(MAX_VALUE_NODES, Math.max(0, Math.floor(n)));
}

/**
 * Checks `value` against `schema`. Never throws. On success the result holds a plain COPY of the value (so nothing
 * can change it between the check and the use); on failure it holds 1 to MAX_SCHEMA_ISSUES issues that name only
 * places the schema defines, never anything from the input.
 */
export function validate<S extends Schema>(
  schema: S,
  value: unknown,
  options?: ValidateOptions,
): ValidationResult<Infer<S>> {
  const ctx: Ctx = { issues: [], path: [], nodes: 0, maxNodes: MAX_VALUE_NODES, aborted: false };
  try {
    ctx.maxNodes = budgetOf(options);
    const def = defOf(schema);
    if (def === undefined) {
      issue(ctx, 'type');
    } else {
      const out = visit(def, value, 0, ctx);
      if (out !== BAD && ctx.issues.length === 0) return { ok: true, value: out as Infer<S> };
    }
  } catch {
    // unreachable by design (every access is guarded); if a bug lets one through, it is still a refusal
  }
  if (ctx.issues.length === 0) ctx.issues.push({ path: '', code: 'type' });
  return { ok: false, issues: ctx.issues };
}

// ---------- unknown() use sites ----------

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Where a schema says `unknown()`, as paths (`/a/b`, an array item is `*`, a union variant is `{name}`), in a fixed
 * order. The protocol's tests pin this list, so a new `unknown()` cannot slip in unnoticed.
 */
export function unknownPaths(schema: Schema): string[] {
  const root = defOf(schema);
  if (root === undefined) return bad('not a schema');
  const out: string[] = [];
  const walk = (d: Def, path: string): void => {
    switch (d.kind) {
      case 'unknown':
        out.push(path);
        break;
      case 'nullable':
        walk(d.inner, path);
        break;
      case 'array':
        walk(d.item, `${path}/*`);
        break;
      case 'object':
        for (const p of [...d.props].sort(byName)) walk(p.def, `${path}/${p.name}`);
        break;
      case 'union':
        for (const v of [...d.variants].sort(byName)) walk(v.def, `${path}/{${v.name}}`);
        break;
      default:
        break;
    }
  };
  walk(root, '');
  return out;
}

// ---------- JSON Schema output ----------

/**
 * The only keywords the output uses (a subset of draft 2020-12), in the order they are written. `$id` and `title`
 * appear on the root only, and only when asked for.
 */
export const JSON_SCHEMA_KEYWORDS: readonly string[] = Object.freeze([
  '$id',
  'title',
  'type',
  'const',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'items',
  'maxItems',
  'properties',
  'required',
  'additionalProperties',
  'oneOf',
]);

type JsonObject = { [key: string]: JsonValue };

/** A schema object with its keywords in the fixed order; a keyword outside the vocabulary is a bug here, and loud. */
function keywords(entries: readonly (readonly [string, JsonValue | undefined])[]): JsonObject {
  const kept = entries.filter((e): e is readonly [string, JsonValue] => e[1] !== undefined);
  for (const [k] of kept) {
    if (!JSON_SCHEMA_KEYWORDS.includes(k))
      throw new Error('schema: keyword outside the vocabulary');
  }
  kept.sort((a, b) => JSON_SCHEMA_KEYWORDS.indexOf(a[0]) - JSON_SCHEMA_KEYWORDS.indexOf(b[0]));
  return Object.fromEntries(kept);
}

function emit(def: Def): JsonObject {
  switch (def.kind) {
    case 'string':
      return keywords([
        ['type', 'string'],
        ['minLength', def.min > 0 ? def.min : undefined],
        ['maxLength', def.max],
        ['pattern', def.source],
      ]);
    case 'int':
      return keywords([
        ['type', 'integer'],
        ['minimum', def.min],
        ['maximum', def.max],
      ]);
    case 'number':
      return keywords([
        ['type', 'number'],
        ['minimum', def.min],
        ['maximum', def.max],
      ]);
    case 'bool':
      return keywords([['type', 'boolean']]);
    case 'literal':
      return keywords([
        ['type', typeof def.value],
        ['const', def.value],
      ]);
    case 'enum':
      return keywords([
        ['type', 'string'],
        ['enum', [...def.values]],
      ]);
    case 'array':
      return keywords([
        ['type', 'array'],
        ['items', emit(def.item)],
        ['maxItems', def.max],
      ]);
    case 'object': {
      const props = [...def.props].sort(byName);
      const required = props.filter((p) => !p.optional).map((p) => p.name);
      return keywords([
        ['type', 'object'],
        ['properties', Object.fromEntries(props.map((p) => [p.name, emit(p.def)]))],
        ['required', required.length > 0 ? required : undefined],
        ['additionalProperties', def.open],
      ]);
    }
    case 'union':
      return keywords([['oneOf', [...def.variants].sort(byName).map((v) => emit(v.def))]]);
    case 'nullable':
      return keywords([['oneOf', [emit(def.inner), keywords([['type', 'null']])]]]);
    case 'unknown':
      return {};
  }
}

/**
 * The JSON Schema (draft 2020-12 subset, see JSON_SCHEMA_KEYWORDS) of a schema. The output is deterministic: the
 * keywords are in a fixed order, and properties, `required` and union variants are sorted by name, so the order the
 * source lists them in does not reach the bytes. An enum keeps its written order. Each call returns a fresh object.
 */
export function toJsonSchema(schema: Schema, o?: { id?: string; title?: string }): JsonSchema {
  const def = defOf(schema);
  if (def === undefined) return bad('not a schema');
  const opts = optionsOf(o);
  for (const k of ['id', 'title']) {
    if (opts[k] !== undefined && typeof opts[k] !== 'string') bad('id and title are strings');
  }
  return keywords([
    ['$id', opts['id'] as string | undefined],
    ['title', opts['title'] as string | undefined],
    ...Object.entries(emit(def)),
  ]);
}

/** The keywords a JSON Schema document uses, sorted and without repeats; property NAMES and data are not keywords. */
export function jsonSchemaKeywords(doc: JsonSchema): string[] {
  const used = new Set<string>();
  const walk = (node: JsonSchema): void => {
    for (const [k, v] of Object.entries(node)) {
      used.add(k);
      if (k === 'properties')
        for (const child of Object.values(v as JsonSchema)) walk(child as JsonSchema);
      else if (k === 'items') walk(v as JsonSchema);
      else if (k === 'oneOf') for (const child of v as readonly JsonSchema[]) walk(child);
    }
  };
  walk(doc);
  return [...used].sort();
}
