// SPDX-License-Identifier: Apache-2.0
// The schema DSL validates what a PEER PROCESS sends, so these tests are adversarial: every test that names a hostile
// input is a way real input could look, and every error is checked for what it must NOT carry (the input).
import { describe, expect, expectTypeOf, test } from 'vitest';
import {
  MAX_ARRAY_ITEMS,
  MAX_JSON_DEPTH,
  MAX_LINE_BYTES_OUT,
  MAX_SCHEMA_ISSUES,
  MAX_STRING_CHARS,
  MAX_VALUE_NODES,
} from './limits';
import {
  JSON_SCHEMA_KEYWORDS,
  jsonSchemaKeywords,
  s,
  toJsonSchema,
  unknownPaths,
  validate,
  type Infer,
  type Issue,
  type Schema,
} from './schema';

// ---------- helpers ----------

/** `path|code` for every issue (empty when the value is valid). */
function issuesOf(schema: Schema, value: unknown, o?: { maxNodes?: number }): string[] {
  const r = validate(schema, value, o);
  return r.ok ? [] : r.issues.map((i) => `${i.path}|${i.code}`);
}

/** An array nested `n` deep (`[[[...]]]`), built without recursion. */
function nested(n: number): unknown {
  let v: unknown = [];
  for (let i = 1; i < n; i++) v = [v];
  return v;
}

/** A counting Proxy: every trap that fires is recorded, then forwarded. */
function spy<T extends object>(target: T, calls: string[]): T {
  const handler: ProxyHandler<T> = {};
  for (const trap of [
    'get',
    'getOwnPropertyDescriptor',
    'getPrototypeOf',
    'has',
    'ownKeys',
    'set',
    'defineProperty',
    'deleteProperty',
  ] as const) {
    (handler as Record<string, unknown>)[trap] = (...args: unknown[]) => {
      calls.push(trap);
      return (Reflect[trap] as (...a: unknown[]) => unknown)(...args);
    };
  }
  return new Proxy(target, handler);
}

const SENTINEL_KEY = 'SENTINEL_KEY_c0ffee_do_not_echo';
const SENTINEL_VAL = 'SENTINEL_VAL_badc0de_do_not_echo';

// ---------- types ----------

describe('types', () => {
  test('infers literal types, optional keys and discriminated unions', () => {
    const shape = s.object({
      a: s.string(),
      b: s.optional(s.int()),
      c: s.literal('x'),
      d: s.enumOf(['p', 'q']),
      e: s.array(s.bool()),
      f: s.nullable(s.string()),
      g: s.optional(s.nullable(s.number())),
      h: s.literal(7),
      i: s.literal(true),
      j: s.unknown(),
    });
    type V = Infer<typeof shape>;
    expectTypeOf<V>().toEqualTypeOf<{
      a: string;
      c: 'x';
      d: 'p' | 'q';
      e: boolean[];
      f: string | null;
      h: 7;
      i: true;
      j: unknown;
      b?: number;
      g?: number | null;
    }>();
    // an optional key may be absent but is not `undefined` (exactOptionalPropertyTypes): it matches the runtime
    expectTypeOf<V['b']>().toEqualTypeOf<number | undefined>();
    // @ts-expect-error `b: undefined` is not a legal value of an optional key (JSON has no undefined)
    const undefinedOptional: V = {
      a: '',
      c: 'x',
      d: 'p',
      e: [],
      f: null,
      h: 7,
      i: true,
      j: 0,
      b: undefined,
    };
    void undefinedOptional;

    const u = s.union('type', {
      user: s.object({ text: s.string() }),
      tool: s.object({ id: s.string(), ok: s.optional(s.bool()) }),
    });
    type U = Infer<typeof u>;
    expect(u.kind).toBe('union');
    expectTypeOf<U>().toEqualTypeOf<
      { type: 'user'; text: string } | { type: 'tool'; id: string; ok?: boolean }
    >();
    const narrow = (x: U): string => (x.type === 'user' ? x.text : x.id);
    void narrow;

    // an open object's value type admits the keys the schema does not name (as `unknown`); a closed one does not
    const open = s.object({ a: s.string() }, { open: true });
    type O = Infer<typeof open>;
    expect(open.kind).toBe('object');
    const o = {} as O;
    expectTypeOf(o.a).toBeString();
    expectTypeOf(o['anything']).toBeUnknown();
    const closedSchema = s.object({ a: s.string() });
    expect(closedSchema.kind).toBe('object');
    const closed = {} as Infer<typeof closedSchema>;
    // @ts-expect-error a closed object has no index signature
    void closed['anything'];

    // the validated value has the inferred type
    const r = validate(shape, {});
    if (r.ok) expectTypeOf(r.value).toEqualTypeOf<V>();
    expectTypeOf(validate(s.string(), 'x')).toEqualTypeOf<
      { ok: true; value: string } | { ok: false; issues: Issue[] }
    >();
  });

  test('the type system rejects what the runtime rejects', () => {
    expect(() => {
      // @ts-expect-error optional is only a member of an object shape
      s.array(s.optional(s.string()));
    }).toThrow(TypeError);
    expect(() => {
      // @ts-expect-error a union variant must be an object schema
      s.union('type', { a: s.string() });
    }).toThrow(TypeError);
    expect(() => {
      // @ts-expect-error a plain object is not a schema
      s.object({ a: { kind: 'string' } });
    }).toThrow(TypeError);
    expect(() => {
      // @ts-expect-error optional(optional()) is meaningless
      s.optional(s.optional(s.string()));
    }).toThrow(TypeError);
    expect(() => {
      // @ts-expect-error a literal is a string, a number or a boolean
      s.literal(null);
    }).toThrow(TypeError);
    expect(() => {
      // @ts-expect-error an open object takes `open: true` only
      s.object({}, { open: 'yes' });
    }).toThrow(TypeError);
  });
});

// ---------- validate: what it accepts and rejects ----------

describe('validate', () => {
  test('accepts what it describes and rejects each kind of mismatch with the right code', () => {
    const inner = s.object({ name: s.string({ max: 5 }) });
    const rows: [string, Schema, unknown, string[]][] = [
      // type
      ['string', s.string(), 'ok', []],
      ['string<-number', s.string(), 1, ['|type']],
      ['string<-null', s.string(), null, ['|type']],
      ['bool', s.bool(), false, []],
      ['bool<-string', s.bool(), 'true', ['|type']],
      ['int<-string', s.int(), '1', ['|type']],
      ['number', s.number(), 1.5, []],
      ['number<-bool', s.number(), true, ['|type']],
      // range / length / pattern
      ['int below min', s.int({ min: 1 }), 0, ['|range']],
      ['int above max', s.int({ max: 3 }), 4, ['|range']],
      ['int at bounds', s.int({ min: 1, max: 3 }), 3, []],
      ['number above max', s.number({ max: 1 }), 1.5, ['|range']],
      ['string too short', s.string({ min: 2 }), 'a', ['|length']],
      ['string too long', s.string({ max: 2 }), 'abc', ['|length']],
      ['string pattern', s.string({ pattern: /^[a-z]+$/ }), 'ab1', ['|pattern']],
      // literal / enum
      ['literal', s.literal('a'), 'a', []],
      ['literal wrong value', s.literal('a'), 'b', ['|enum']],
      ['literal wrong type', s.literal('a'), 1, ['|type']],
      ['literal number', s.literal(2), 2, []],
      ['literal bool', s.literal(false), false, []],
      ['enum', s.enumOf(['a', 'b']), 'b', []],
      ['enum wrong value', s.enumOf(['a', 'b']), 'c', ['|enum']],
      ['enum wrong type', s.enumOf(['a', 'b']), 2, ['|type']],
      // array
      ['array', s.array(s.int()), [1, 2], []],
      ['array<-object', s.array(s.int()), {}, ['|type']],
      ['array too long', s.array(s.int(), { max: 1 }), [1, 2], ['|length']],
      ['array item', s.array(s.int()), [1, 'x', 3], ['/1|type']],
      ['array of objects', s.array(inner), [{ name: 'a' }, { name: 1 }], ['/1/name|type']],
      // object
      ['object', inner, { name: 'a' }, []],
      ['object<-null', inner, null, ['|type']],
      ['object<-array', inner, [], ['|type']],
      ['object<-string', inner, 'x', ['|type']],
      ['missing key', inner, {}, ['/name|missing']],
      [
        'nested path',
        s.object({ a: s.object({ b: s.array(s.int()) }) }),
        { a: { b: [0, 'x'] } },
        ['/a/b/1|type'],
      ],
      // nullable
      ['nullable null', s.nullable(s.int()), null, []],
      ['nullable inner', s.nullable(s.int()), 3, []],
      ['nullable mismatch', s.nullable(s.int()), 'x', ['|type']],
      // unknown
      ['unknown object', s.unknown(), { a: [1, { b: null }] }, []],
      ['unknown null', s.unknown(), null, []],
      ['unknown undefined', s.unknown(), undefined, ['|type']],
    ];
    for (const [name, schema, value, expected] of rows) {
      expect(issuesOf(schema, value), name).toEqual(expected);
      const r = validate(schema, value);
      expect(r.ok, name).toBe(expected.length === 0);
    }
  });

  test('a valid result is a plain copy: later changes to the input do not reach it', () => {
    const schema = s.object({ list: s.array(s.object({ n: s.int() })), meta: s.unknown() });
    const input = { list: [{ n: 1 }], meta: { deep: [1, 2, { x: 1 }] } };
    const r = validate(schema, input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual(input);
    expect(r.value).not.toBe(input);
    expect(r.value.list).not.toBe(input.list);
    expect(r.value.list[0]).not.toBe(input.list[0]);
    expect(r.value.meta).not.toBe(input.meta);
    input.list[0]!.n = 99;
    (input.meta.deep as unknown[]).push('late');
    expect(r.value).toEqual({ list: [{ n: 1 }], meta: { deep: [1, 2, { x: 1 }] } });
  });

  test('a closed object rejects unknown keys and an open one keeps them', () => {
    const closed = s.object({ a: s.int() });
    const open = s.object({ a: s.int() }, { open: true });
    expect(issuesOf(closed, { a: 1, extra: 1 })).toEqual(['|unknown_key']);
    // one issue per object, however many unknown keys it has (a count of nothing is not information)
    expect(issuesOf(closed, { a: 1, x: 1, y: 2, z: 3 })).toEqual(['|unknown_key']);
    expect(issuesOf(closed, { a: 1, extra: { nested: 1 } })).toEqual(['|unknown_key']);
    expect(issuesOf(s.object({ o: closed }), { o: { a: 1, extra: 1 } })).toEqual([
      '/o|unknown_key',
    ]);
    // a missing key and an unknown key are both reported
    expect(issuesOf(closed, { extra: 1 }).sort()).toEqual(['/a|missing', '|unknown_key']);
    // the default is closed
    expect(issuesOf(s.object({}), { a: 1 })).toEqual(['|unknown_key']);
    expect(issuesOf(s.object({}, { open: false }), { a: 1 })).toEqual(['|unknown_key']);

    const r = validate(open, { a: 1, extra: { deep: [1, 'two', null] }, other: 'x' });
    expect(r).toEqual({ ok: true, value: { a: 1, extra: { deep: [1, 'two', null] }, other: 'x' } });
    // an open object's extras are still data: they are walked, so non-JSON in them is refused
    expect(issuesOf(open, { a: 1, extra: undefined })).toEqual(['|type']);
    expect(issuesOf(open, { a: 1, extra: () => 1 })).toEqual(['|type']);
    expect(issuesOf(open, { a: 1, extra: NaN })).toEqual(['|type']);
    expect(issuesOf(open, { a: 'x', extra: 1 })).toEqual(['/a|type']);
  });

  test('integers must be safe integers', () => {
    const i = s.int();
    for (const ok of [0, 1, -1, 42, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1e2, 5.0]) {
      expect(issuesOf(i, ok), String(ok)).toEqual([]);
    }
    for (const bad of [
      1.5,
      -0.1,
      Number.EPSILON,
      NaN,
      Infinity,
      -Infinity,
      '1',
      null,
      true,
      [],
      1n,
    ]) {
      expect(issuesOf(i, bad), String(bad)).toEqual(['|type']);
    }
    // whole numbers beyond 2^53 are refused as a range (they have already lost precision in JSON.parse)
    for (const big of [2 ** 53, -(2 ** 53), 1e300, Number.MAX_VALUE]) {
      expect(issuesOf(i, big), String(big)).toEqual(['|range']);
    }
    // what the parser really does with such text: the value that arrives is already rounded, and refused
    expect(issuesOf(i, JSON.parse('9007199254740993'))).toEqual(['|range']);
    expect(issuesOf(i, JSON.parse('123456789012345678901234567890'))).toEqual(['|range']);
    expect(issuesOf(i, JSON.parse('1e400'))).toEqual(['|type']); // Infinity
    expect(issuesOf(i, JSON.parse('-1e400'))).toEqual(['|type']);
    expect(issuesOf(i, JSON.parse('1.0'))).toEqual([]);
    expect(issuesOf(i, JSON.parse('0.5e1'))).toEqual([]); // 5
    expect(issuesOf(i, JSON.parse('1e-7'))).toEqual(['|type']);
    // user bounds are inside the safe range
    expect(issuesOf(s.int({ min: 0 }), -1)).toEqual(['|range']);
    expect(() => s.int({ max: 2 ** 53 })).toThrow(RangeError);
    expect(() => s.int({ min: 0.5 })).toThrow(RangeError);
    // `number` takes any finite number and never NaN or Infinity
    for (const bad of [NaN, Infinity, -Infinity])
      expect(issuesOf(s.number(), bad), String(bad)).toEqual(['|type']);
    expect(issuesOf(s.number(), 1e300)).toEqual([]);
    expect(issuesOf(s.number({ min: 0, max: 1 }), 1.0000001)).toEqual(['|range']);
  });

  test('negative zero is normalised to zero everywhere', () => {
    for (const schema of [s.int(), s.number(), s.literal(0), s.unknown()]) {
      const r = validate(schema, -0);
      expect(r.ok).toBe(true);
      if (r.ok) expect(Object.is(r.value, 0)).toBe(true);
    }
    const r = validate(s.object({ a: s.array(s.int()), b: s.unknown() }), {
      a: [-0],
      b: { c: [-0] },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Object.is(r.value.a[0], 0)).toBe(true);
      expect(Object.is((r.value.b as { c: number[] }).c[0], 0)).toBe(true);
    }
    expect(validate(s.int({ min: 0, max: 0 }), -0).ok).toBe(true);
    expect(validate(s.literal(-0), -0).ok).toBe(true);
  });

  test('a pattern that can take exponential or high-polynomial time is refused when the schema is made', () => {
    // /^(a+)+$/ on 'a'x30 + '!' takes tens of seconds: it must never become a schema (no clock: the schema is refused)
    const hostile = [
      /^(a+)+$/,
      /^(a|aa)+$/,
      /^(a*)*$/,
      /^(?:a+)+$/,
      /^(a+){2}$/,
      /^(.*a){12}$/,
      /^a?a?a?a?$/,
      /^.*.*.*.*$/,
      /(a)\1/,
      /(?=a)a/,
      /(?!b)a/,
      /(?<=a)b/,
      /(?<!a)b/,
    ];
    for (const re of hostile)
      expect(() => s.string({ pattern: re }), String(re)).toThrow(TypeError);
    // plain anchored forms with up to three quantifiers stay allowed (escapes and classes are not quantifiers)
    for (const re of [
      /^[a-z]+$/,
      /^x/,
      /y$/,
      /[0-9]/,
      /^.{0,3}$/,
      /^[a-z]+\.[a-z]*$/,
      /^\++\*+$/,
      /^(ab|cd)$/,
    ])
      expect(() => s.string({ pattern: re }), String(re)).not.toThrow();
  });

  test('a string with a pattern is at most 1024 characters, so a pattern is only ever run on short text', () => {
    const p = s.string({ pattern: /^a*$/ });
    expect(issuesOf(p, 'a'.repeat(1024))).toEqual([]);
    expect(issuesOf(p, 'a'.repeat(1025))).toEqual(['|length']);
    expect(issuesOf(p, `${'a'.repeat(1023)}b`)).toEqual(['|pattern']); // long strings are really matched
    expect(() => s.string({ pattern: /a/, max: 1025 })).toThrow(RangeError);
    expect(() => s.string({ pattern: /a/, max: 1024 })).not.toThrow();
    expect(toJsonSchema(p)).toMatchObject({ maxLength: 1024, pattern: '^a*$' });
  });

  test('a lone surrogate in a KEY of an unknown() value is refused, not copied', () => {
    expect(validate(s.unknown(), { ['a\ud800']: 1 }).ok).toBe(false);
    expect(validate(s.unknown(), { x: { ['\udc00']: 1 } }).ok).toBe(false);
    expect(validate(s.object({}, { open: true }), { ['k\ud800']: 1 }).ok).toBe(false);
    expect(validate(s.unknown(), { ['a\ud83d\ude00']: 1 }).ok).toBe(true);
  });

  test('string min, max and pattern', () => {
    const astral = '\u{1F600}'; // one character, two UTF-16 units
    // lengths are counted in characters (code points), as JSON Schema does, not in UTF-16 units
    expect(issuesOf(s.string({ max: 2 }), astral + astral)).toEqual([]);
    expect(issuesOf(s.string({ max: 2 }), astral.repeat(3))).toEqual(['|length']);
    expect(issuesOf(s.string({ min: 2 }), astral)).toEqual(['|length']);
    expect(issuesOf(s.string({ min: 2 }), astral + 'a')).toEqual([]);
    expect(issuesOf(s.string({ min: 0, max: 0 }), '')).toEqual([]);
    expect(issuesOf(s.string({ min: 1 }), '')).toEqual(['|length']);
    // the pattern is a search, as in JSON Schema: the author anchors it
    expect(issuesOf(s.string({ pattern: /[0-9]/ }), 'a1b')).toEqual([]);
    expect(issuesOf(s.string({ pattern: /^[0-9]$/ }), 'a1b')).toEqual(['|pattern']);
    // the pattern is judged after the length, and only on a string
    expect(issuesOf(s.string({ max: 1, pattern: /^[0-9]+$/ }), 'abc')).toEqual(['|length']);
    expect(issuesOf(s.string({ pattern: /x/ }), 5)).toEqual(['|type']);
    // a global or sticky RegExp carries state between calls: refused when the schema is defined
    expect(() => s.string({ pattern: /a/g })).toThrow(TypeError);
    expect(() => s.string({ pattern: /a/y })).toThrow(TypeError);
    expect(() => s.string({ pattern: /a/i })).toThrow(TypeError); // flags cannot travel in a JSON Schema
    expect(() => s.string({ pattern: 'a' as unknown as RegExp })).toThrow(TypeError);
    // the pattern is copied: a later change to the caller's RegExp does not reach the schema
    const re = /^a$/;
    const withRe = s.string({ pattern: re });
    re.test = () => true;
    Object.defineProperty(re, 'source', { value: '.' });
    expect(issuesOf(withRe, 'b')).toEqual(['|pattern']);
    // no string is longer than the default limit, and the limit is enforced without scanning a huge string
    expect(issuesOf(s.string(), 'a'.repeat(MAX_STRING_CHARS))).toEqual([]);
    expect(issuesOf(s.string(), 'a'.repeat(MAX_STRING_CHARS + 1))).toEqual(['|length']);
    expect(issuesOf(s.string(), 'a'.repeat(2 * MAX_STRING_CHARS + 1))).toEqual(['|length']);
    expect(issuesOf(s.string(), astral.repeat(MAX_STRING_CHARS))).toEqual([]); // 2 units each: the longest legal text
    expect(issuesOf(s.string(), astral.repeat(MAX_STRING_CHARS + 1))).toEqual(['|length']);
    // bad definitions
    for (const o of [
      { min: -1 },
      { max: 1.5 },
      { min: 3, max: 2 },
      { max: MAX_STRING_CHARS + 1 },
      { min: NaN },
    ]) {
      expect(() => s.string(o), JSON.stringify(o)).toThrow(RangeError);
    }
  });

  test('lone surrogates are refused wherever they sit', () => {
    const lone = ['\ud800', '\udc00', 'a\ud800', '\ud800a', '\udc00\ud800', 'x\udbffy'];
    for (const bad of lone) {
      expect(issuesOf(s.string(), bad), JSON.stringify(bad)).toEqual(['|type']);
      expect(issuesOf(s.unknown(), bad)).toEqual(['|type']);
      expect(issuesOf(s.array(s.unknown()), ['ok', bad])).toEqual(['/1|type']);
      expect(issuesOf(s.object({ a: s.unknown() }), { a: { deep: [bad] } })).toEqual(['/a|type']);
      // a surrogate in a key of an open object (the key is data too), and in an enum position
      expect(issuesOf(s.object({}, { open: true }), { [bad]: 1 })).toEqual(['|type']);
      expect(issuesOf(s.enumOf(['a']), bad)).toEqual(['|type']);
    }
    // a well-formed pair is one character
    expect(issuesOf(s.string({ max: 1 }), '\ud83d\ude00')).toEqual([]);
    // what a hostile peer really sends: a JSON escape of one half of a pair
    expect(issuesOf(s.string(), JSON.parse('"\\ud800"'))).toEqual(['|type']);
    expect(issuesOf(s.string(), JSON.parse('"\\ud83d\\ude00"'))).toEqual([]);
  });

  test('a union with a missing or unknown discriminator is rejected as variant', () => {
    const u = s.union('type', {
      a: s.object({ x: s.int() }),
      b: s.object({ y: s.string() }),
      constructor: s.object({ z: s.bool() }),
    });
    expect(issuesOf(u, { type: 'a', x: 1 })).toEqual([]);
    expect(issuesOf(u, { type: 'b', y: 'q' })).toEqual([]);
    expect(issuesOf(u, { type: 'constructor', z: true })).toEqual([]);
    // missing, unknown, of the wrong type: all `variant`, at the discriminator
    expect(issuesOf(u, { x: 1 })).toEqual(['/type|variant']);
    expect(issuesOf(u, { type: 'c', x: 1 })).toEqual(['/type|variant']);
    expect(issuesOf(u, { type: 1, x: 1 })).toEqual(['/type|variant']);
    expect(issuesOf(u, { type: null })).toEqual(['/type|variant']);
    expect(issuesOf(u, { type: ['a'] })).toEqual(['/type|variant']);
    expect(issuesOf(u, { type: { a: 1 } })).toEqual(['/type|variant']);
    expect(issuesOf(u, { type: undefined, x: 1 })).toEqual(['/type|variant']);
    expect(issuesOf(u, { type: 'A', x: 1 })).toEqual(['/type|variant']); // exact match only
    expect(issuesOf(u, { type: 'a ', x: 1 })).toEqual(['/type|variant']);
    // names that exist on every JavaScript object are not variants unless declared
    for (const name of [
      'toString',
      'valueOf',
      'hasOwnProperty',
      '__proto__',
      'prototype',
      'isPrototypeOf',
    ]) {
      expect(issuesOf(u, { type: name }), name).toEqual(['/type|variant']);
    }
    // not an object at all
    for (const v of [null, 1, 'a', [], [{ type: 'a' }]]) expect(issuesOf(u, v)).toEqual(['|type']);
    // the chosen variant decides the rest: a key of another variant is an unknown key, a missing one is missing
    expect(issuesOf(u, { type: 'a', y: 'q' }).sort()).toEqual(['/x|missing', '|unknown_key']);
    expect(issuesOf(u, { type: 'a', x: 'no' })).toEqual(['/x|type']);
    // variants with the same shape are told apart by the discriminator alone
    const twin = s.union('k', { one: s.object({ v: s.int() }), two: s.object({ v: s.int() }) });
    expect(validate(twin, { k: 'two', v: 1 })).toEqual({ ok: true, value: { k: 'two', v: 1 } });
    // an open variant keeps unknown keys; a closed one does not
    const mixed = s.union('t', { open: s.object({}, { open: true }), shut: s.object({}) });
    expect(issuesOf(mixed, { t: 'open', more: 1 })).toEqual([]);
    expect(issuesOf(mixed, { t: 'shut', more: 1 })).toEqual(['|unknown_key']);
    // a union inside a union
    const nestedUnion = s.union('outer', { in: s.object({ v: u }) });
    expect(issuesOf(nestedUnion, { outer: 'in', v: { type: 'a', x: 1 } })).toEqual([]);
    expect(issuesOf(nestedUnion, { outer: 'in', v: { type: 'q' } })).toEqual(['/v/type|variant']);
    // a discriminator that is a getter is never invoked
    let called = false;
    const trap = {
      get type() {
        called = true;
        return 'a';
      },
    };
    expect(issuesOf(u, trap)).toEqual(['/type|variant']);
    expect(called).toBe(false);
  });

  test('absent, optional, nullable and undefined are four different things', () => {
    const req = s.object({ a: s.string() });
    const opt = s.object({ a: s.optional(s.string()) });
    const nul = s.object({ a: s.nullable(s.string()) });
    const optNul = s.object({ a: s.optional(s.nullable(s.string())) });
    const table: [string, Schema, unknown, string[]][] = [
      ['required, absent', req, {}, ['/a|missing']],
      ['required, undefined', req, { a: undefined }, ['/a|type']],
      ['required, null', req, { a: null }, ['/a|type']],
      ['optional, absent', opt, {}, []],
      ['optional, undefined', opt, { a: undefined }, ['/a|type']],
      ['optional, null', opt, { a: null }, ['/a|type']],
      ['optional, value', opt, { a: 'x' }, []],
      ['nullable, absent', nul, {}, ['/a|missing']],
      ['nullable, undefined', nul, { a: undefined }, ['/a|type']],
      ['nullable, null', nul, { a: null }, []],
      ['optional nullable, absent', optNul, {}, []],
      ['optional nullable, null', optNul, { a: null }, []],
      ['optional nullable, undefined', optNul, { a: undefined }, ['/a|type']],
    ];
    for (const [name, schema, value, expected] of table)
      expect(issuesOf(schema, value), name).toEqual(expected);
    // an absent optional key stays absent in the result (no `a: undefined` appears)
    const r = validate(opt, {});
    expect(r).toEqual({ ok: true, value: {} });
    if (r.ok) expect('a' in r.value).toBe(false);
    // null is not "unknown" and nullable of unknown is just unknown
    const u = s.unknown();
    expect(s.nullable(u)).toBe(u);
    const n = s.nullable(s.int());
    expect(s.nullable(n)).toBe(n);
  });

  test('keys that exist on every object are ordinary names', () => {
    // a schema may declare them, and they then behave like any other key
    const sch = s.object({ constructor: s.string(), toString: s.optional(s.int()) });
    expect(issuesOf(sch, { constructor: 'x' })).toEqual([]);
    expect(issuesOf(sch, { constructor: 'x', toString: 1 })).toEqual([]);
    expect(issuesOf(sch, { constructor: 1 })).toEqual(['/constructor|type']);
    expect(issuesOf(sch, {})).toEqual(['/constructor|missing']);
    // and when a schema does not declare them they are unknown keys (not "found" on the prototype)
    const plain = s.object({ a: s.int() });
    for (const k of [
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'prototype',
      'isPrototypeOf',
      '__defineGetter__',
    ]) {
      expect(issuesOf(plain, { a: 1, [k]: 1 }), k).toEqual(['|unknown_key']);
    }
    // a declared key cannot be `__proto__` (an object literal cannot even say it), nor an unprintable name
    expect(() => s.object({ ['__proto__']: s.int() })).toThrow(TypeError);
    expect(() => s.object({ '': s.int() })).toThrow(TypeError);
    expect(() => s.object({ 'a b': s.int() })).toThrow(TypeError);
    expect(() => s.object({ 'a\nb': s.int() })).toThrow(TypeError);
    expect(() => s.object({ ['a'.repeat(65)]: s.int() })).toThrow(TypeError);
    expect(() => s.object({ é: s.int() })).toThrow(TypeError);
    // `{ __proto__: x }` in an object literal sets the prototype instead of making a key: refused, not silently lost
    expect(() => s.object({ __proto__: { a: s.int() } } as never)).toThrow(TypeError);
  });

  test('__proto__ in input does not pollute and is treated as an ordinary unknown key', () => {
    const hostile = [
      '{"a":1,"__proto__":{"polluted":"yes"}}',
      '{"a":1,"constructor":{"prototype":{"polluted":"yes"}}}',
      '{"__proto__":{"__proto__":{"polluted":"yes"}},"a":1}',
      '{"a":1,"__proto__":null}',
      '{"a":{"__proto__":{"polluted":"yes"}}}',
    ];
    const closed = s.object({ a: s.unknown() });
    const open = s.object({ a: s.unknown() }, { open: true });
    for (const text of hostile) {
      const value = JSON.parse(text) as unknown; // JSON.parse makes `__proto__` an OWN property
      const rc = validate(closed, value);
      const ro = validate(open, value);
      // closed: unknown key (or, for a nested `__proto__` inside the unknown() value, fine and copied as data)
      if (!rc.ok) expect(rc.issues).toEqual([{ path: '', code: 'unknown_key' }]);
      expect(ro.ok, text).toBe(true);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
      if (ro.ok) {
        // the copy has an ordinary prototype and holds `__proto__` (if at all) as plain own data
        expect(Object.getPrototypeOf(ro.value)).toBe(Object.prototype);
        expect((ro.value as Record<string, unknown>)['polluted']).toBeUndefined();
        if (Object.hasOwn(value as object, '__proto__')) {
          expect(Object.hasOwn(ro.value, '__proto__')).toBe(true);
          expect(Object.getOwnPropertyDescriptor(ro.value, '__proto__')?.value).toEqual(
            (value as Record<string, unknown>)['__proto__'],
          );
        }
      }
    }
    // the same, nested in `unknown()` and in arrays, and as a discriminator value and an enum value
    const deepValue = JSON.parse(
      '{"a":[{"__proto__":{"polluted":"yes"}},{"constructor":1}]}',
    ) as unknown;
    const r = validate(closed, deepValue);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const a = (r.value as { a: Record<string, unknown>[] }).a;
      expect(Object.getPrototypeOf(a[0])).toBe(Object.prototype);
      expect(a[0]!['polluted']).toBeUndefined();
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(issuesOf(s.enumOf(['a']), '__proto__')).toEqual(['|enum']);
    expect(issuesOf(s.literal('a'), '__proto__')).toEqual(['|enum']);
  });

  test('plain data only: classes, functions, symbols, accessors, Proxies and exotic objects are not JSON', () => {
    class Point {
      x = 1;
    }
    const sch = s.object({ a: s.unknown() });
    const nonJson: [string, unknown][] = [
      ['class instance', new Point()],
      ['Map', new Map()],
      ['Set', new Set()],
      ['Date', new Date(0)],
      ['RegExp', /x/],
      ['Error', new Error('boom')],
      ['typed array', new Uint8Array(2)],
      ['boxed string', Object('x')],
      ['function', () => 1],
      ['symbol', Symbol('s')],
      ['bigint', 10n],
      ['undefined', undefined],
      ['promise', Promise.resolve(1)],
      ['array subclass', new (class extends Array {})()],
    ];
    for (const [name, v] of nonJson) {
      expect(issuesOf(s.unknown(), v), name).toEqual(['|type']);
      expect(issuesOf(sch, { a: v }), name).toEqual(['/a|type']);
      expect(issuesOf(s.object({}, { open: true }), { extra: v }), name).toEqual(['|type']);
      expect(issuesOf(s.array(s.unknown()), [v]), name).toEqual(['/0|type']);
    }
    // an object with a null prototype is plain data
    const nullProto = Object.assign(Object.create(null) as object, { a: 1 });
    expect(validate(s.object({ a: s.int() }), nullProto)).toEqual({ ok: true, value: { a: 1 } });
    const r = validate(s.object({ a: s.unknown() }), { a: nullProto });
    expect(r.ok && Object.getPrototypeOf(r.value.a as object) === Object.prototype).toBe(true);
    // symbol keys and non-enumerable properties are not JSON
    expect(issuesOf(s.object({ a: s.int() }), { a: 1, [Symbol('k')]: 1 })).toEqual(['|type']);
    expect(
      issuesOf(
        s.object({ a: s.int() }),
        Object.defineProperty({}, 'a', { value: 1, enumerable: false }),
      ),
    ).toEqual(['/a|type']);
    // inherited keys do not count as present
    expect(issuesOf(s.object({ a: s.int() }), Object.create({ a: 1 }))).toEqual(['|type']);
  });

  test('getters and setters are never invoked', () => {
    let calls = 0;
    const getter = {
      get a() {
        calls++;
        throw new Error('getter ran');
      },
    };
    const setter = {
      set a(_v: number) {
        calls++;
      },
    };
    expect(issuesOf(s.object({ a: s.int() }), getter)).toEqual(['/a|type']);
    expect(issuesOf(s.object({ a: s.int() }), setter)).toEqual(['/a|type']);
    expect(issuesOf(s.unknown(), getter)).toEqual(['|type']);
    expect(issuesOf(s.unknown(), [getter])).toEqual(['|type']);
    expect(issuesOf(s.object({}, { open: true }), getter)).toEqual(['|type']);
    const arr = [1, 2, 3];
    Object.defineProperty(arr, 1, {
      get() {
        calls++;
        return 2;
      },
      enumerable: true,
    });
    expect(issuesOf(s.array(s.int()), arr)).toEqual(['/1|type']);
    expect(calls).toBe(0);
  });

  test('a Proxy is read through its traps once, and a throwing trap is an issue, not an exception', () => {
    const hostile = (trap: string): object =>
      new Proxy({ a: 1 }, {
        [trap]: () => {
          throw new Error('trap ran');
        },
      } as ProxyHandler<object>);
    for (const trap of ['ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'get', 'has']) {
      for (const schema of [s.object({ a: s.int() }), s.object({}, { open: true }), s.unknown()]) {
        let r: ReturnType<typeof validate> | undefined;
        expect(() => {
          r = validate(schema, hostile(trap));
        }, trap).not.toThrow();
        // a trap that is never consulted for this schema may legitimately let the value pass; what must never happen
        // is an exception or an echo of the trap's message
        if (r && !r.ok) expect(JSON.stringify(r.issues)).not.toContain('trap ran');
      }
    }
    // a throwing array Proxy: length and element reads are guarded too
    const arrProxy = new Proxy([1, 2], {
      getOwnPropertyDescriptor() {
        throw new Error('trap ran');
      },
    });
    expect(issuesOf(s.array(s.int()), arrProxy)).not.toEqual([]);
    // a well-behaved Proxy is just data: it is copied, and a trap that lies on later reads changes nothing
    const calls: string[] = [];
    const ok = validate(s.object({ a: s.int() }), spy({ a: 1 }, calls));
    expect(ok).toEqual({ ok: true, value: { a: 1 } });
    // `get` is never used (values come from descriptors, once each)
    expect(calls).not.toContain('get');
    expect(calls.filter((c) => c === 'getOwnPropertyDescriptor')).toHaveLength(1);
    expect(calls.filter((c) => c === 'ownKeys')).toHaveLength(1);
  });

  test('sparse and decorated arrays are not JSON arrays', () => {
    const intArr = s.array(s.int());
    expect(issuesOf(intArr, [1, , 3])).not.toEqual([]);
    expect(issuesOf(intArr, new Array(5))).not.toEqual([]);
    expect(issuesOf(s.unknown(), new Array(3))).toEqual(['|type']);
    expect(issuesOf(intArr, Object.assign([1, 2], { extra: 'x' }))).not.toEqual([]);
    expect(issuesOf(intArr, Object.assign([1, 2], { [Symbol('s')]: 1 }))).not.toEqual([]);
    // an index that is a hole, plus an extra property, keeps the key count right: still refused
    const trick = Object.assign([1, 2, 3], { x: 1 });
    delete (trick as Record<number, unknown>)[1];
    expect(issuesOf(s.unknown(), trick)).toEqual(['|type']);
    // an empty array and a dense one are fine
    expect(issuesOf(intArr, [])).toEqual([]);
    expect(issuesOf(intArr, [0, 1, 2])).toEqual([]);
  });

  test('a huge array is refused by its length, before any element is read', () => {
    const calls: string[] = [];
    // length 2^32 - 1, no elements: refused without a loop (a loop to length would never finish)
    const huge = spy(new Array(2 ** 32 - 1), calls);
    expect(issuesOf(s.array(s.int()), huge)).toEqual(['|length']);
    expect(issuesOf(s.unknown(), huge)).toEqual(['|length']);
    expect(calls).not.toContain('ownKeys');
    expect(issuesOf(s.array(s.int(), { max: 2 }), [1, 2, 3])).toEqual(['|length']);
    expect(issuesOf(s.unknown(), new Array(MAX_ARRAY_ITEMS + 1).fill(0))).toEqual(['|length']);
    expect(() => s.array(s.int(), { max: MAX_ARRAY_ITEMS + 1 })).toThrow(RangeError);
    expect(() => s.array(s.int(), { max: -1 })).toThrow(RangeError);
    expect(() => s.array(s.int(), { max: 1.5 })).toThrow(RangeError);
    // an array at the user's limit is fine
    expect(issuesOf(s.array(s.int(), { max: 3 }), [1, 2, 3])).toEqual([]);
  });

  test('a value nested deeper than the limit is rejected before it is walked', () => {
    // the limit is MAX_JSON_DEPTH levels of array or object: [[]] is 2
    expect(MAX_JSON_DEPTH).toBe(32);
    expect(issuesOf(s.unknown(), nested(MAX_JSON_DEPTH))).toEqual([]);
    expect(issuesOf(s.unknown(), nested(MAX_JSON_DEPTH + 1))).toEqual(['|depth']);
    // an object holds one level too
    const inObject = (n: number): unknown => ({ a: nested(n) });
    expect(issuesOf(s.object({ a: s.unknown() }), inObject(MAX_JSON_DEPTH - 1))).toEqual([]);
    expect(issuesOf(s.object({ a: s.unknown() }), inObject(MAX_JSON_DEPTH))).toEqual(['/a|depth']);
    // open-object extras count the same
    expect(issuesOf(s.object({}, { open: true }), { x: nested(MAX_JSON_DEPTH - 1) })).toEqual([]);
    expect(issuesOf(s.object({}, { open: true }), { x: nested(MAX_JSON_DEPTH) })).toEqual([
      '|depth',
    ]);
    // far deeper than any stack: no recursion over the input, no overflow
    for (const n of [1000, 100_000, 1_000_000]) {
      expect(issuesOf(s.unknown(), nested(n)), String(n)).toEqual(['|depth']);
      expect(issuesOf(s.array(s.unknown()), nested(n)), String(n)).toEqual(['/0|depth']);
    }
    let deepObj: unknown = {};
    for (let i = 0; i < 100_000; i++) deepObj = { k: deepObj };
    expect(issuesOf(s.unknown(), deepObj)).toEqual(['|depth']);
    expect(issuesOf(s.object({}, { open: true }), deepObj)).toEqual(['|depth']);
    // a schema nested as deep as the value is checked against the same limit
    let deepSchema: Schema = s.int();
    for (let i = 0; i < MAX_JSON_DEPTH + 2; i++) deepSchema = s.array(deepSchema);
    expect(issuesOf(deepSchema, nested(MAX_JSON_DEPTH + 1))).toEqual([
      `${'/0'.repeat(MAX_JSON_DEPTH)}|depth`,
    ]);
    // "before it is walked": the container that is too deep is not even asked its prototype or keys
    const calls: string[] = [];
    let probe: unknown = spy([], calls);
    for (let i = 0; i < MAX_JSON_DEPTH; i++) probe = [probe];
    expect(issuesOf(s.unknown(), probe)).toEqual(['|depth']);
    expect(calls).toEqual([]);
    const callsTyped: string[] = [];
    let probe2: unknown = spy({}, callsTyped);
    for (let i = 0; i < MAX_JSON_DEPTH; i++) probe2 = { a: probe2 };
    expect(issuesOf(s.object({}, { open: true }), probe2)).toEqual(['|depth']);
    expect(callsTyped).toEqual([]);
  });

  test('cyclic and shared inputs are bounded (a cycle cannot come from JSON, but must not hang)', () => {
    const a: Record<string, unknown> = {};
    a['self'] = a;
    expect(issuesOf(s.unknown(), a)).toEqual(['|depth']);
    expect(issuesOf(s.object({}, { open: true }), a)).toEqual(['|depth']);
    expect(issuesOf(s.object({ self: s.unknown() }), a)).toEqual(['/self|depth']);
    expect(issuesOf(s.object({}), a)).toEqual(['|unknown_key']); // never descended into
    const arr: unknown[] = [];
    arr.push(arr, arr);
    expect(issuesOf(s.unknown(), arr)).toEqual(['|depth']);
    expect(issuesOf(s.array(s.unknown()), arr)).toEqual(['/0|depth', '/1|depth']);
    const mutual: Record<string, unknown> = { list: [] };
    (mutual['list'] as unknown[]).push(mutual);
    expect(issuesOf(s.unknown(), mutual)).toEqual(['|depth']);
    // a value that shares sub-trees ("a DAG") is not a cycle, but its unrolled size can be 2^31: the node budget stops it
    let dag: unknown[] = [];
    for (let i = 0; i < MAX_JSON_DEPTH - 1; i++) dag = [dag, dag];
    expect(issuesOf(s.unknown(), dag, { maxNodes: 5000 })).toEqual(['|length']);
    expect(issuesOf(s.array(s.unknown()), dag, { maxNodes: 5000 })).toEqual(['/0|length']);
    // the budget is a work cap on the walk, not a quirk of one schema: a flat value within it passes
    expect(issuesOf(s.unknown(), [1, 2, 3], { maxNodes: 4 })).toEqual([]);
    expect(issuesOf(s.unknown(), [1, 2, 3], { maxNodes: 3 })).toEqual(['|length']);
    // the option can only tighten, and the default is the documented limit
    expect(MAX_VALUE_NODES).toBe(MAX_LINE_BYTES_OUT / 2);
    expect(issuesOf(s.unknown(), [1, 2, 3], { maxNodes: -1 })).toEqual(['|length']);
    expect(issuesOf(s.unknown(), [1, 2, 3], { maxNodes: Number.NaN })).toEqual([]);
  });

  test('the issues list is capped', () => {
    expect(MAX_SCHEMA_ISSUES).toBe(16);
    const shape: Record<string, Schema> = {};
    for (let i = 0; i < 40; i++) shape[`k${i}`] = s.string();
    const many = s.object(shape);
    const r = validate(many, {});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues).toHaveLength(MAX_SCHEMA_ISSUES);
      expect(r.issues[0]).toEqual({ path: '/k0', code: 'missing' }); // in definition order
    }
    const r2 = validate(
      s.array(s.int()),
      Array.from({ length: 1000 }, () => 'x'),
    );
    expect(r2.ok === false && r2.issues.length).toBe(MAX_SCHEMA_ISSUES);
    const r3 = validate(
      s.array(s.object({ a: s.int() })),
      Array.from({ length: 100 }, () => ({ a: 1, b: 2, c: 3 })),
    );
    expect(r3.ok === false && r3.issues.length).toBe(MAX_SCHEMA_ISSUES);
    // once the cap is reached the walk stops: a trap on a later element is never consulted
    const calls: string[] = [];
    const value: unknown[] = Array.from({ length: MAX_SCHEMA_ISSUES }, () => 'x');
    value.push(spy([], calls));
    expect(validate(s.array(s.int()), value).ok).toBe(false);
    expect(calls).toEqual([]);
  });

  test('issues never contain the input value or the unknown key name', () => {
    const schema = s.object(
      {
        name: s.string({ max: 3, pattern: /^[a-z]+$/ }),
        mode: s.enumOf(['a', 'b']),
        n: s.int({ min: 0, max: 3 }),
        tag: s.literal('fixed'),
        list: s.array(s.string({ max: 2 }), { max: 2 }),
        u: s.union('kind', { x: s.object({ v: s.int() }) }),
        any: s.unknown(),
        nested: s.object({ deep: s.string() }),
      },
      {},
    );
    const open = s.object({ name: s.string({ max: 3 }) }, { open: true });
    const samples: unknown[] = [
      { [SENTINEL_KEY]: SENTINEL_VAL },
      {
        name: SENTINEL_VAL,
        mode: SENTINEL_VAL,
        n: SENTINEL_VAL,
        tag: SENTINEL_VAL,
        list: SENTINEL_VAL,
        u: SENTINEL_VAL,
      },
      {
        name: SENTINEL_VAL,
        mode: SENTINEL_VAL,
        n: 99,
        tag: SENTINEL_VAL,
        list: [SENTINEL_VAL, SENTINEL_VAL, SENTINEL_VAL],
      },
      {
        u: { kind: SENTINEL_VAL, [SENTINEL_KEY]: 1 },
        any: { [SENTINEL_KEY]: SENTINEL_VAL },
        nested: { [SENTINEL_KEY]: SENTINEL_VAL },
      },
      { u: { [SENTINEL_KEY]: SENTINEL_VAL } },
      { any: () => SENTINEL_VAL, nested: { deep: SENTINEL_VAL + '\ud800' } },
      { any: { [SENTINEL_KEY + '\ud800']: 1 } },
      { any: nested(40), [SENTINEL_KEY]: nested(3) },
      { list: [SENTINEL_VAL], [SENTINEL_VAL]: SENTINEL_KEY },
    ];
    for (const v of samples) {
      for (const sch of [schema, open]) {
        const r = validate(sch, v);
        if (!r.ok) {
          const text = JSON.stringify(r.issues);
          expect(text).not.toContain('SENTINEL');
          for (const i of r.issues) {
            expect(Object.keys(i).sort()).toEqual(['code', 'path']);
            expect(i.path).toMatch(/^(\/[A-Za-z0-9_~]+|\/\d+)*$/);
          }
        }
      }
    }
    // the definition-time errors do not echo the offending name either
    const msgs: string[] = [];
    for (const f of [
      () => s.object({ [`bad key ${SENTINEL_KEY}`]: s.int() }),
      () => s.object({ [SENTINEL_KEY.repeat(5)]: s.int() }),
      () => s.enumOf([SENTINEL_VAL, SENTINEL_VAL]),
      () => s.union(`bad ${SENTINEL_KEY}`, {}),
      () => s.union('kind', { a: s.object({ kind: s.int() }), [SENTINEL_VAL]: 1 as never }),
    ]) {
      try {
        f();
        msgs.push('no throw');
      } catch (e) {
        msgs.push((e as Error).message);
      }
    }
    expect(msgs.join('\n')).not.toContain('SENTINEL');
    expect(msgs).not.toContain('no throw');
  });

  test('paths are JSON-pointer-like: names and indexes only, with ~ and / escaped', () => {
    const odd = s.object({ 'a/b': s.int(), 'c~d': s.array(s.object({ 'e.f': s.int() })) });
    expect(issuesOf(odd, { 'a/b': 'x', 'c~d': [{ 'e.f': 'x' }] }).sort()).toEqual([
      '/a~1b|type',
      '/c~0d/0/e.f|type',
    ]);
    // a path is bounded even when the schema is deep
    let deep: Schema = s.int();
    for (let i = 0; i < 31; i++) deep = s.object({ ['k'.repeat(60)]: deep });
    let v: unknown = 'x';
    for (let i = 0; i < 31; i++) v = { ['k'.repeat(60)]: v };
    const r = validate(deep, v);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues[0]!.path.length).toBeLessThanOrEqual(256);
      expect(r.issues[0]!.code).toBe('type');
    }
  });

  test('validate never throws for any input, including cyclic objects, getters that throw, huge arrays and prototype keys', () => {
    const schemas: Schema[] = [
      s.unknown(),
      s.string(),
      s.int(),
      s.object({ a: s.int() }),
      s.object({ a: s.unknown() }, { open: true }),
      s.array(s.unknown()),
      s.union('t', { x: s.object({}) }),
      s.nullable(s.string()),
    ];
    const cyclic: Record<string, unknown> = {};
    cyclic['me'] = cyclic;
    const throwingGetter = {
      get a(): never {
        throw new Error('nope');
      },
    };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const inputs: unknown[] = [
      undefined,
      null,
      NaN,
      Symbol('x'),
      10n,
      () => 0,
      cyclic,
      throwingGetter,
      revoked.proxy,
      new Array(2 ** 32 - 1),
      new Array(1e7),
      JSON.parse('{"__proto__":{"a":1},"constructor":{"prototype":{}}}'),
      Object.create(null),
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('x');
          },
        },
      ),
      new Proxy([], {
        get: () => {
          throw new Error('x');
        },
      }),
      new Proxy(
        {},
        {
          getPrototypeOf: () => {
            throw new Error('x');
          },
        },
      ),
      Object.freeze({ a: 1 }),
      Object.seal([1]),
      'x'.repeat(10_000_000),
    ];
    for (const sch of schemas) {
      for (const input of inputs) {
        expect(() => validate(sch, input)).not.toThrow();
        const r = validate(sch, input);
        if (!r.ok) {
          expect(r.issues.length).toBeGreaterThan(0);
          expect(r.issues.length).toBeLessThanOrEqual(MAX_SCHEMA_ISSUES);
        }
      }
    }
    // a schema that is not one of ours is a failed validation, not an exception
    for (const forged of [null, undefined, 1, 'string', {}, { kind: 'string' }, [], () => 0]) {
      expect(() => validate(forged as never, 'x')).not.toThrow();
      expect(validate(forged as never, 'x').ok).toBe(false);
    }
  });
});

// ---------- the schema object ----------

describe('schemas are immutable values', () => {
  test('a schema does not change when the objects it was built from change', () => {
    const values = ['a', 'b'];
    const e = s.enumOf(values);
    values.push('c');
    values[0] = 'z';
    expect(issuesOf(e, 'c')).toEqual(['|enum']);
    expect(issuesOf(e, 'a')).toEqual([]);
    expect(issuesOf(e, 'z')).toEqual(['|enum']);

    const shape: Record<string, Schema> = { a: s.int() };
    const o = s.object(shape);
    shape['b'] = s.int();
    delete shape['a'];
    expect(issuesOf(o, { a: 1 })).toEqual([]);
    expect(issuesOf(o, { a: 1, b: 2 })).toEqual(['|unknown_key']);

    const variants = { x: s.object({}) };
    const u = s.union('t', variants);
    (variants as Record<string, Schema>)['y'] = s.object({});
    expect(issuesOf(u, { t: 'y' })).toEqual(['/t|variant']);

    const json = JSON.stringify(toJsonSchema(o));
    expect(JSON.stringify(toJsonSchema(o))).toBe(json);
  });

  test('schemas are frozen handles that cannot be forged or edited', () => {
    for (const schema of [
      s.string(),
      s.int(),
      s.object({}),
      s.array(s.int()),
      s.union('t', { a: s.object({}) }),
    ]) {
      expect(Object.isFrozen(schema)).toBe(true);
      expect(() => {
        (schema as unknown as Record<string, unknown>)['kind'] = 'int';
      }).toThrow(TypeError);
    }
    const o = s.optional(s.int());
    expect(Object.isFrozen(o)).toBe(true);
    // a hand-made lookalike is not accepted where a schema is expected
    expect(() => s.array({ kind: 'int' } as never)).toThrow(TypeError);
    expect(() => s.object({ a: { kind: 'optional' } as never })).toThrow(TypeError);
    expect(() => s.nullable(undefined as never)).toThrow(TypeError);
  });

  test('bad definitions are refused when they are written, with messages that carry no input', () => {
    const throwing: [string, () => unknown][] = [
      ['enum empty', () => s.enumOf([])],
      ['enum duplicate', () => s.enumOf(['a', 'a'])],
      ['enum non-string', () => s.enumOf([1 as never])],
      ['enum not an array', () => s.enumOf('ab' as never)],
      ['literal NaN', () => s.literal(NaN)],
      ['literal Infinity', () => s.literal(Infinity)],
      ['literal object', () => s.literal({} as never)],
      ['union empty name key', () => s.union('', { a: s.object({}) })],
      ['union discriminator collides', () => s.union('t', { a: s.object({ t: s.string() }) })],
      ['union with no variants', () => s.union('t', {})],
      ['union bad discriminator', () => s.union('bad key', { a: s.object({}) })],
      ['union non-object variants', () => s.union('t', null as never)],
      ['object shape null', () => s.object(null as never)],
      ['object shape array', () => s.object([] as never)],
      ['object bad option', () => s.object({}, null as never)],
      ['optional of non-schema', () => s.optional(1 as never)],
      ['array item not a schema', () => s.array(undefined as never)],
    ];
    for (const [name, f] of throwing) expect(f, name).toThrow(/^schema: [a-z ,.;:()'`\-_]+$/i);
    // `literal(-0)` is the literal 0
    expect(validate(s.literal(-0), 0).ok).toBe(true);
  });
});

// ---------- unknown() ----------

describe('unknown()', () => {
  test('its use sites can be listed (a test of the protocol keeps the count fixed)', () => {
    expect(unknownPaths(s.string())).toEqual([]);
    expect(unknownPaths(s.unknown())).toEqual(['']);
    const schema = s.object({
      a: s.unknown(),
      b: s.array(s.unknown()),
      c: s.optional(s.nullable(s.object({ d: s.unknown() }))),
      e: s.union('t', { x: s.object({ f: s.unknown() }), y: s.object({}) }),
      z: s.int(),
    });
    expect(unknownPaths(schema)).toEqual(['/a', '/b/*', '/c/d', '/e/{x}/f']);
    expect(unknownPaths(schema)).toEqual(unknownPaths(schema)); // deterministic
    // a schema that never says unknown() has none, however it is composed
    expect(unknownPaths(s.object({ a: s.array(s.object({ b: s.string() })) }))).toEqual([]);
    expect(() => unknownPaths({} as never)).toThrow(TypeError);
  });
});

// ---------- JSON Schema output ----------

describe('toJsonSchema', () => {
  const sample = s.object(
    {
      name: s.string({ min: 1, max: 64, pattern: /^[a-z]+$/ }),
      count: s.int({ min: 0, max: 10 }),
      ratio: s.optional(s.number({ min: 0, max: 1 })),
      flag: s.bool(),
      mode: s.enumOf(['suggest', 'auto-edit', 'full-auto']),
      kind: s.literal('v1'),
      tags: s.array(s.string({ max: 8 }), { max: 4 }),
      note: s.nullable(s.string({ max: 100 })),
      meta: s.optional(s.unknown()),
      item: s.union('type', {
        user: s.object({ text: s.string({ max: 10 }) }),
        tool: s.object({ id: s.string({ max: 5 }) }, { open: true }),
      }),
    },
    { open: false },
  );

  test('toJsonSchema output is stable (same definition, same bytes)', () => {
    const first = JSON.stringify(toJsonSchema(sample, { id: 'urn:test:sample', title: 'Sample' }));
    expect(JSON.stringify(toJsonSchema(sample, { id: 'urn:test:sample', title: 'Sample' }))).toBe(
      first,
    );
    // the order of the keys in the source does not reach the output: properties, required and variants are sorted
    const reversed = s.object(
      Object.fromEntries(
        Object.entries({ b: s.int(), a: s.string(), c: s.optional(s.bool()) }).reverse(),
      ),
    );
    const forward = s.object({ a: s.string(), b: s.int(), c: s.optional(s.bool()) });
    expect(JSON.stringify(toJsonSchema(reversed))).toBe(JSON.stringify(toJsonSchema(forward)));
    const u1 = s.union('t', { b: s.object({}), a: s.object({}) });
    const u2 = s.union('t', { a: s.object({}), b: s.object({}) });
    expect(JSON.stringify(toJsonSchema(u1))).toBe(JSON.stringify(toJsonSchema(u2)));
    // an enum keeps the order it was written in (it is a list for people too)
    expect(toJsonSchema(s.enumOf(['z', 'a', 'm']))).toEqual({
      type: 'string',
      enum: ['z', 'a', 'm'],
    });
    // the output is a fresh object each time: editing it cannot change the next one
    const mutated = toJsonSchema(forward) as { properties: Record<string, unknown> };
    delete (mutated.properties as Record<string, unknown>)['a'];
    expect(Object.keys((toJsonSchema(forward) as { properties: object }).properties)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  test('the exact output for a small definition is pinned (key order included)', () => {
    const small = s.object({
      b: s.optional(s.int({ min: 1 })),
      a: s.string({ max: 3, pattern: /^x/ }),
      z: s.nullable(s.enumOf(['p', 'q'])),
    });
    expect(JSON.stringify(toJsonSchema(small, { id: 'urn:x', title: 'T' }))).toBe(
      '{"$id":"urn:x","title":"T","type":"object","properties":{' +
        '"a":{"type":"string","maxLength":3,"pattern":"^x"},' +
        '"b":{"type":"integer","minimum":1,"maximum":9007199254740991},' +
        '"z":{"oneOf":[{"type":"string","enum":["p","q"]},{"type":"null"}]}},' +
        '"required":["a","z"],"additionalProperties":false}',
    );
    expect(JSON.stringify(toJsonSchema(s.unknown()))).toBe('{}');
    expect(JSON.stringify(toJsonSchema(s.literal(3)))).toBe('{"type":"number","const":3}');
    expect(JSON.stringify(toJsonSchema(s.literal(false)))).toBe('{"type":"boolean","const":false}');
    expect(JSON.stringify(toJsonSchema(s.number({ min: -1.5, max: 2 })))).toBe(
      '{"type":"number","minimum":-1.5,"maximum":2}',
    );
    expect(JSON.stringify(toJsonSchema(s.array(s.bool(), { max: 3 })))).toBe(
      '{"type":"array","items":{"type":"boolean"},"maxItems":3}',
    );
    expect(JSON.stringify(toJsonSchema(s.string({ min: 2 })))).toBe(
      `{"type":"string","minLength":2,"maxLength":${MAX_STRING_CHARS}}`,
    );
    expect(JSON.stringify(toJsonSchema(s.object({}, { open: true })))).toBe(
      '{"type":"object","properties":{},"additionalProperties":true}',
    );
    expect(
      JSON.stringify(
        toJsonSchema(
          s.union('t', {
            b: s.object({ y: s.bool() }, { open: true }),
            a: s.object({ x: s.int({ min: 0, max: 1 }) }),
          }),
        ),
      ),
    ).toBe(
      '{"oneOf":[' +
        '{"type":"object","properties":{"t":{"type":"string","const":"a"},"x":{"type":"integer","minimum":0,"maximum":1}},"required":["t","x"],"additionalProperties":false},' +
        '{"type":"object","properties":{"t":{"type":"string","const":"b"},"y":{"type":"boolean"}},"required":["t","y"],"additionalProperties":true}]}',
    );
  });

  test('toJsonSchema uses only the documented vocabulary', () => {
    expect([...JSON_SCHEMA_KEYWORDS].sort()).toEqual(
      [
        '$id',
        'additionalProperties',
        'const',
        'enum',
        'items',
        'maxItems',
        'maxLength',
        'maximum',
        'minLength',
        'minimum',
        'oneOf',
        'pattern',
        'properties',
        'required',
        'title',
        'type',
      ].sort(),
    );
    const out = toJsonSchema(sample, { id: 'urn:test:sample', title: 'Sample' });
    const used = jsonSchemaKeywords(out);
    for (const k of used) expect(JSON_SCHEMA_KEYWORDS, k).toContain(k);
    // every documented keyword is exercised by this one definition (no dead vocabulary, no hidden extras)
    expect(used).toEqual([...JSON_SCHEMA_KEYWORDS].sort());
    // property NAMES are not keywords: a property called `enum` or `$ref` is data
    const tricky = s.object({ enum: s.int(), $ref: s.string(), oneOf: s.bool() });
    expect(jsonSchemaKeywords(toJsonSchema(tricky))).toEqual(
      [
        'additionalProperties',
        'maxLength',
        'maximum',
        'minimum',
        'properties',
        'required',
        'type',
      ].sort(),
    );
    // nothing from outside the subset ever appears, for any construct
    for (const schema of [
      s.unknown(),
      s.nullable(s.int()),
      s.union('t', { a: s.object({}) }),
      s.array(s.array(s.bool())),
      s.literal('x'),
    ]) {
      for (const k of jsonSchemaKeywords(toJsonSchema(schema)))
        expect(JSON_SCHEMA_KEYWORDS).toContain(k);
    }
    // the root carries `$id` and `title` only when asked
    expect(Object.keys(toJsonSchema(s.int()))).toEqual(['type', 'minimum', 'maximum']);
    expect(Object.keys(toJsonSchema(s.int(), { title: 'T' }))[0]).toBe('title');
    expect(() => toJsonSchema({} as never)).toThrow(TypeError);
  });

  test('the output is plain JSON that survives a round trip unchanged', () => {
    const out = toJsonSchema(sample, { id: 'urn:test:sample', title: 'Sample' });
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
    expect(JSON.stringify(JSON.parse(JSON.stringify(out)))).toBe(JSON.stringify(out));
    // the output cannot carry `__proto__` as a key (a shape cannot declare it), and has ordinary prototypes
    const visit = (v: unknown): void => {
      if (typeof v !== 'object' || v === null) return;
      expect([Object.prototype, Array.prototype]).toContain(Object.getPrototypeOf(v));
      expect(Object.keys(v)).not.toContain('__proto__');
      for (const c of Object.values(v)) visit(c);
    };
    visit(out);
  });
});

// ---------- limits ----------

describe('the limits the DSL uses', () => {
  test('are named in limits.ts and related to the line limits they derive from', () => {
    expect(MAX_SCHEMA_ISSUES).toBe(16);
    // a string cannot be longer (in characters) than the longest line (in bytes)
    expect(MAX_STRING_CHARS).toBeLessThanOrEqual(MAX_LINE_BYTES_OUT);
    // an array needs at least two bytes per element ("0,"), and so does any other node
    expect(MAX_ARRAY_ITEMS * 2).toBeLessThanOrEqual(MAX_LINE_BYTES_OUT);
    expect(MAX_VALUE_NODES * 2).toBeLessThanOrEqual(MAX_LINE_BYTES_OUT);
    expect(MAX_ARRAY_ITEMS).toBeLessThanOrEqual(MAX_VALUE_NODES);
  });
});

// ---------- fuzz ----------

/** A small seeded generator (mulberry32): the same seed, the same run, on every machine. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('fuzz', () => {
  const ITERATIONS = Number(process.env['FUZZ_ITERATIONS'] ?? 20_000);
  const SEED = Number(process.env['FUZZ_SEED'] ?? 0x5eed);

  const item = s.object({ id: s.string({ max: 8 }), n: s.optional(s.int({ min: 0, max: 9 })) });
  const union = s.union('type', {
    one: s.object({ v: s.literal(1) }),
    two: s.object({ w: s.array(s.bool(), { max: 4 }) }, { open: true }),
  });
  const SCHEMAS: Schema[] = [
    s.unknown(),
    s.object({
      a: s.string({ pattern: /^[a-z]+$/, max: 6 }),
      b: s.optional(s.array(item, { max: 4 })),
      c: s.nullable(s.enumOf(['x', 'y'])),
    }),
    s.object({ meta: s.unknown(), n: s.number({ min: -1, max: 1 }) }, { open: true }),
    union,
    s.array(union, { max: 5 }),
    s.int({ min: -5, max: 5 }),
    s.string({ min: 1, max: 5 }),
    s.nullable(s.object({ u: union })),
  ];
  // the only names a path may be built from: what the schemas above declare, and array indexes
  const PATH = /^(\/(a|b|c|id|n|meta|u|v|w|type|\d+))*$/;

  const KEYS = [
    'a',
    'b',
    'c',
    'id',
    'n',
    'meta',
    'u',
    'v',
    'w',
    'type',
    'one',
    'two',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    SENTINEL_KEY,
    '',
    '\ud800',
    'é',
  ];
  const STRINGS = [
    '',
    'x',
    'abc',
    'one',
    'two',
    'a',
    SENTINEL_VAL,
    '\ud800',
    '\udc00x',
    '😀',
    'é',
    'a'.repeat(300),
    '__proto__',
    'constructor',
  ];
  const NUMBERS = [
    0,
    -0,
    1,
    -1,
    2,
    9,
    1.5,
    -0.5,
    NaN,
    Infinity,
    -Infinity,
    2 ** 53,
    -(2 ** 53),
    1e300,
    Number.EPSILON,
    4,
  ];

  class Exotic {
    own = 1;
  }

  function gen(r: () => number, depth: number): unknown {
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const k = Math.floor(r() * (depth > 4 ? 9 : 24));
    switch (k) {
      case 0:
        return null;
      case 1:
        return r() < 0.5;
      case 2:
      case 3:
        return pick(NUMBERS);
      case 4:
      case 5:
        return pick(STRINGS);
      case 6:
        return undefined;
      case 7:
        return pick([
          1n,
          Symbol('s'),
          () => 1,
          new Date(0),
          new Map(),
          new Exotic(),
          /x/,
          new Error('e'),
        ]);
      case 8:
        return pick(NUMBERS);
      case 9:
      case 10:
      case 11: {
        const n = Math.floor(r() * 5);
        return Array.from({ length: n }, () => gen(r, depth + 1));
      }
      case 12:
      case 13:
      case 14:
      case 15: {
        const o: Record<string, unknown> = {};
        const n = Math.floor(r() * 5);
        for (let i = 0; i < n; i++) {
          const key = pick(KEYS);
          // `__proto__` as an OWN key, the way JSON.parse makes it (an assignment would set the prototype instead)
          Object.defineProperty(o, key, {
            value: gen(r, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return o;
      }
      case 16: {
        // a shape that is likely to pass: a discriminated object with the right keys
        return {
          type: pick(['one', 'two', 'zzz']),
          v: 1,
          w: [true, false],
          a: 'abc',
          c: pick(['x', null, 'q']),
          meta: gen(r, depth + 1),
          n: 0.5,
          id: 'q',
        };
      }
      case 17:
        return JSON.parse(
          pick([
            '{"__proto__":{"polluted":1}}',
            '{"a":"abc","__proto__":[]}',
            '{"constructor":{"prototype":{"polluted":1}}}',
            '[[],[[]],{"a":{"b":{}}}]',
          ]),
        );
      case 18: {
        const o: Record<string, unknown> = { a: 'abc' };
        Object.defineProperty(o, pick(KEYS), {
          get: () => {
            throw new Error('getter ran');
          },
          enumerable: true,
        });
        return o;
      }
      case 19:
        return new Proxy(
          { a: 'abc' },
          pick<ProxyHandler<object>>([
            {},
            {
              ownKeys: () => {
                throw new Error('t');
              },
            },
            {
              getOwnPropertyDescriptor: () => {
                throw new Error('t');
              },
            },
            {
              getPrototypeOf: () => {
                throw new Error('t');
              },
            },
          ]),
        );
      case 20: {
        const o: Record<string, unknown> = {};
        o['self'] = o;
        o['a'] = [o];
        return o;
      }
      case 21: {
        const a = [1, 2, 3];
        delete (a as Record<number, unknown>)[1]; // a hole
        return pick([
          a,
          Object.assign([1], { x: 1 }),
          new Array(r() < 0.5 ? 7 : 2 ** 32 - 1),
          Object.create(null),
        ]);
      }
      default: {
        let v: unknown = pick(['x', 1, null, {}]);
        for (let i = 0, n = 30 + Math.floor(r() * 8); i < n; i++) v = r() < 0.5 ? [v] : { a: v };
        return v;
      }
    }
  }

  /** Deep scan for what a validated value must never contain. */
  function assertPlain(v: unknown, seen = new Set<unknown>()): void {
    if (typeof v === 'string') {
      expect(/[\ud800-\udfff]/.test(v.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''))).toBe(false);
      return;
    }
    if (typeof v === 'number') {
      expect(Number.isFinite(v)).toBe(true);
      expect(Object.is(v, -0)).toBe(false);
      return;
    }
    if (v === null || typeof v === 'boolean') return;
    expect(typeof v).toBe('object');
    expect(seen.has(v)).toBe(false);
    seen.add(v);
    const proto = Object.getPrototypeOf(v);
    expect(proto === Object.prototype || proto === Array.prototype).toBe(true);
    for (const key of Reflect.ownKeys(v as object)) {
      expect(typeof key).toBe('string');
      const d = Object.getOwnPropertyDescriptor(v, key)!;
      expect('value' in d).toBe(true);
      if (key !== 'length' || !Array.isArray(v)) assertPlain(d.value, seen);
    }
  }

  test('fuzz: random values never throw and never echo input', { timeout: 300_000 }, () => {
    const r = rng(SEED);
    const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort().join();
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      const schema = SCHEMAS[Math.floor(r() * SCHEMAS.length)]!;
      const value = gen(r, 0);
      let res: ReturnType<typeof validate> | undefined;
      try {
        res = validate(schema, value);
      } catch (e) {
        throw new Error(`validate threw at iteration ${i} (seed ${SEED}): ${(e as Error).message}`);
      }
      if (res.ok) {
        accepted++;
        assertPlain(res.value);
      } else {
        rejected++;
        expect(res.issues.length, `iteration ${i}`).toBeGreaterThan(0);
        expect(res.issues.length, `iteration ${i}`).toBeLessThanOrEqual(MAX_SCHEMA_ISSUES);
        const text = JSON.stringify(res.issues);
        expect(text, `iteration ${i}`).not.toContain('SENTINEL');
        expect(text, `iteration ${i}`).not.toContain('getter ran');
        for (const issue of res.issues) {
          expect(Object.keys(issue).sort()).toEqual(['code', 'path']);
          expect(issue.path, `iteration ${i}`).toMatch(PATH);
          expect(issue.code).toMatch(
            /^(type|missing|unknown_key|range|length|enum|pattern|variant|depth)$/,
          );
        }
      }
    }
    // the run is not vacuous: both outcomes happen, and nothing leaked into Object.prototype
    expect(accepted).toBeGreaterThan(ITERATIONS / 50);
    expect(rejected).toBeGreaterThan(ITERATIONS / 5);
    expect(Object.getOwnPropertyNames(Object.prototype).sort().join()).toBe(protoBefore);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(([] as unknown as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  test('fuzz: the same seed gives the same outcomes (the run is reproducible)', () => {
    const run = (): string => {
      const r = rng(SEED + 1);
      const out: string[] = [];
      for (let i = 0; i < 300; i++) {
        const schema = SCHEMAS[Math.floor(r() * SCHEMAS.length)]!;
        const res = validate(schema, gen(r, 0));
        out.push(res.ok ? 'ok' : res.issues.map((x) => `${x.path}|${x.code}`).join(','));
      }
      return out.join(';');
    };
    expect(run()).toBe(run());
  });
});
