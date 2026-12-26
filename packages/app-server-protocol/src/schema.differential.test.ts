// SPDX-License-Identifier: Apache-2.0
// The JSON Schema that `toJsonSchema` emits is what Frapto Desktop (and anyone else) reads, so it must mean what
// `validate` means. This test reads the emitted schema with a SEPARATE, minimal evaluator (written here, knowing only
// the documented vocabulary, sharing no code with schema.ts) and checks that the two agree on thousands of generated
// values: valid ones, and ones with one random defect each. A disagreement is a bug in the DSL or in its output.
import { describe, expect, test } from 'vitest';
import { s, toJsonSchema, validate, type Optional, type Schema } from './schema';

// ---------- the independent evaluator (the vocabulary of the documented subset, nothing else) ----------

type J = null | boolean | number | string | J[] | { [k: string]: J };
type Obj = { [k: string]: J };

/** What JSON can carry: no lone surrogate (in a string or a key) and no NaN or Infinity. JSON Schema has no way to say it. */
function representable(v: unknown): boolean {
  if (typeof v === 'string')
    return !/[\ud800-\udfff]/.test(v.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''));
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(representable);
  if (v !== null && typeof v === 'object')
    return Object.entries(v).every(([k, x]) => representable(k) && representable(x));
  return true;
}

function evalSchema(sc: Obj, v: unknown): boolean {
  if (sc['oneOf'] !== undefined)
    return (sc['oneOf'] as Obj[]).filter((x) => evalSchema(x, v)).length === 1;
  if ('const' in sc && v !== sc['const']) return false;
  if ('enum' in sc && !(sc['enum'] as J[]).includes(v as J)) return false;
  const num = (x: number): boolean =>
    (sc['minimum'] === undefined || x >= (sc['minimum'] as number)) &&
    (sc['maximum'] === undefined || x <= (sc['maximum'] as number));
  switch (sc['type']) {
    case undefined:
      return true;
    case 'null':
      return v === null;
    case 'boolean':
      return typeof v === 'boolean';
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) && num(v);
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v) && num(v);
    case 'string': {
      if (typeof v !== 'string') return false;
      const n = [...v].length; // characters, as JSON Schema counts them
      return (
        n >= ((sc['minLength'] as number | undefined) ?? 0) &&
        n <= ((sc['maxLength'] as number | undefined) ?? Infinity) &&
        (sc['pattern'] === undefined || new RegExp(sc['pattern'] as string).test(v))
      );
    }
    case 'array':
      return (
        Array.isArray(v) &&
        v.length <= ((sc['maxItems'] as number | undefined) ?? Infinity) &&
        v.every((x) => evalSchema(sc['items'] as Obj, x))
      );
    case 'object': {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
      const props = (sc['properties'] ?? {}) as Record<string, Obj>;
      if (!((sc['required'] ?? []) as string[]).every((k) => Object.hasOwn(v, k))) return false;
      return Object.entries(v).every(([k, x]) =>
        Object.hasOwn(props, k) ? evalSchema(props[k]!, x) : sc['additionalProperties'] !== false,
      );
    }
    default:
      throw new Error(
        'the evaluator does not know this type: the output left the documented vocabulary',
      );
  }
}

/** Both sides read the same value; `representable` is the one rule JSON Schema cannot express (see schema.ts). */
const agrees = (schema: Schema, value: unknown): { dsl: boolean; ref: boolean } => ({
  dsl: validate(schema, value).ok,
  ref: representable(value) && evalSchema(toJsonSchema(schema) as Obj, value),
});

// ---------- generation: a spec tree builds the DSL schema and a value for it ----------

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

type Prop = { name: string; spec: Spec; optional: boolean };
type Spec =
  | { k: 'string'; min?: number; max?: number; pattern?: string }
  | { k: 'int' | 'number'; min?: number; max?: number }
  | { k: 'bool' | 'unknown' }
  | { k: 'literal'; v: string | number | boolean }
  | { k: 'enum'; vs: string[] }
  | { k: 'array'; item: Spec; max?: number }
  | { k: 'object'; props: Prop[]; open: boolean }
  | { k: 'union'; d: string; variants: { name: string; props: Prop[]; open: boolean }[] }
  | { k: 'nullable'; inner: Spec };

const NAMES = ['a', 'b', 'c', 'kind', 'x', 'y', 'constructor', 'toString', 'a/b', 'z'];
const PATTERNS = ['^[a-c]+$', '^x', 'y$', '[0-9]', '^.{0,3}$'];

function genSpec(r: () => number, depth: number): Spec {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const props = (): Prop[] => {
    const names = [...NAMES].sort(() => r() - 0.5).slice(0, Math.floor(r() * 4));
    return names.map((name) => ({ name, spec: genSpec(r, depth + 1), optional: r() < 0.3 }));
  };
  const k = Math.floor(r() * (depth >= 3 ? 8 : 14));
  switch (k) {
    case 0:
      return {
        k: 'string',
        ...(r() < 0.5 ? { min: Math.floor(r() * 3) } : {}),
        ...(r() < 0.6 ? { max: 2 + Math.floor(r() * 4) } : {}),
        ...(r() < 0.4 ? { pattern: pick(PATTERNS) } : {}),
      };
    case 1:
      return { k: 'int', ...(r() < 0.5 ? { min: -2 } : {}), ...(r() < 0.5 ? { max: 3 } : {}) };
    case 2:
      return {
        k: 'number',
        ...(r() < 0.5 ? { min: -1.5 } : {}),
        ...(r() < 0.5 ? { max: 2.5 } : {}),
      };
    case 3:
      return { k: 'bool' };
    case 4:
      return { k: 'literal', v: pick<string | number | boolean>(['lit', 7, true, false, 0]) };
    case 5:
      return { k: 'enum', vs: pick([['p', 'q'], ['one'], ['a', 'b', 'c']]) };
    case 6:
      return { k: 'unknown' };
    case 7:
      return { k: 'string', max: 3 };
    case 8:
    case 9:
      return { k: 'array', item: genSpec(r, depth + 1), ...(r() < 0.5 ? { max: 3 } : {}) };
    case 10:
    case 11:
      return { k: 'object', props: props(), open: r() < 0.4 };
    case 12:
      return { k: 'nullable', inner: genSpec(r, depth + 1) };
    default: {
      const names = ['one', 'two', 'constructor'].slice(0, 1 + Math.floor(r() * 3));
      return {
        k: 'union',
        d: 't',
        variants: names.map((name) => ({
          name,
          props: props().filter((p) => p.name !== 't'),
          open: r() < 0.3,
        })),
      };
    }
  }
}

function build(spec: Spec): Schema {
  const shape = (props: Prop[]): Record<string, Schema | Optional<Schema>> => {
    const out: Record<string, Schema | Optional<Schema>> = {};
    for (const p of props) out[p.name] = p.optional ? s.optional(build(p.spec)) : build(p.spec);
    return out;
  };
  switch (spec.k) {
    case 'string':
      return s.string({
        ...(spec.min !== undefined ? { min: spec.min } : {}),
        ...(spec.max !== undefined ? { max: spec.max } : {}),
        ...(spec.pattern !== undefined ? { pattern: new RegExp(spec.pattern) } : {}),
      });
    case 'int':
      return s.int({
        ...(spec.min !== undefined ? { min: spec.min } : {}),
        ...(spec.max !== undefined ? { max: spec.max } : {}),
      });
    case 'number':
      return s.number({
        ...(spec.min !== undefined ? { min: spec.min } : {}),
        ...(spec.max !== undefined ? { max: spec.max } : {}),
      });
    case 'bool':
      return s.bool();
    case 'unknown':
      return s.unknown();
    case 'literal':
      return s.literal(spec.v);
    case 'enum':
      return s.enumOf(spec.vs);
    case 'array':
      return s.array(build(spec.item), spec.max !== undefined ? { max: spec.max } : {});
    case 'nullable':
      return s.nullable(build(spec.inner));
    case 'object':
      return spec.open ? s.object(shape(spec.props), { open: true }) : s.object(shape(spec.props));
    case 'union': {
      const variants: Record<string, ReturnType<typeof s.object>> = {};
      for (const v of spec.variants)
        variants[v.name] = v.open
          ? s.object(shape(v.props), { open: true })
          : s.object(shape(v.props));
      return s.union(spec.d, variants);
    }
  }
}

function genValue(r: () => number, spec: Spec): unknown {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const objectOf = (
    props: Prop[],
    extra: Record<string, unknown>,
    open: boolean,
  ): Record<string, unknown> => {
    const o: Record<string, unknown> = { ...extra };
    for (const p of props) if (!p.optional || r() < 0.6) o[p.name] = genValue(r, p.spec);
    if (open && r() < 0.5) o['extra'] = genValue(r, { k: 'unknown' });
    return o;
  };
  switch (spec.k) {
    case 'string': {
      const lo = spec.min ?? 0;
      const hi = spec.max ?? lo + 3;
      for (let tries = 0; tries < 20; tries++) {
        const n = lo + Math.floor(r() * (Math.min(hi, lo + 4) - lo + 1));
        const str = Array.from({ length: n }, () =>
          pick(['a', 'b', 'x', 'y', '1', '😀', 'é']),
        ).join('');
        if (spec.pattern === undefined || new RegExp(spec.pattern).test(str)) return str;
      }
      return 'abc';
    }
    case 'int':
      return Math.min(spec.max ?? 3, Math.max(spec.min ?? -2, Math.floor(r() * 6) - 2));
    case 'number':
      return Math.min(spec.max ?? 2.5, Math.max(spec.min ?? -1.5, r() * 4 - 1.5));
    case 'bool':
      return r() < 0.5;
    case 'unknown':
      return pick<unknown>([null, 1, 'x', [1, [2]], { a: { b: [null] } }, true, -0]);
    case 'literal':
      return spec.v;
    case 'enum':
      return pick(spec.vs);
    case 'array':
      return Array.from({ length: Math.floor(r() * ((spec.max ?? 3) + 1)) }, () =>
        genValue(r, spec.item),
      );
    case 'nullable':
      return r() < 0.3 ? null : genValue(r, spec.inner);
    case 'object':
      return objectOf(spec.props, {}, spec.open);
    case 'union': {
      const v = pick(spec.variants);
      return objectOf(v.props, { [spec.d]: v.name }, v.open);
    }
  }
}

// ---------- mutation: one random defect somewhere in the value ----------

function collect(v: unknown, path: (string | number)[], out: (string | number)[][]): void {
  out.push(path);
  if (Array.isArray(v)) v.forEach((x, i) => collect(x, [...path, i], out));
  else if (v !== null && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) collect(x, [...path, k], out);
}

function mutate(r: () => number, value: unknown): unknown {
  const root = structuredClone(value) as unknown;
  const paths: (string | number)[][] = [];
  collect(root, [], paths);
  const path = paths[Math.floor(r() * paths.length)]!;
  const replacements: unknown[] = [
    null,
    0,
    -0,
    1,
    1.5,
    -1,
    99,
    2 ** 53,
    NaN,
    Infinity,
    '',
    'zzz',
    'a',
    '\ud800',
    '😀😀😀😀😀',
    true,
    false,
    [],
    [1],
    {},
    { extra: 1 },
    { t: 'one' },
    { t: 'zzz' },
    { t: 5 },
  ];
  const how = Math.floor(r() * 4);
  if (path.length === 0) return replacements[Math.floor(r() * replacements.length)];
  let parent = root as Record<string | number, unknown>;
  for (const seg of path.slice(0, -1)) parent = parent[seg] as Record<string | number, unknown>;
  const last = path[path.length - 1]!;
  if (how === 0 && !Array.isArray(parent)) delete parent[last];
  else if (how === 1 && !Array.isArray(parent))
    parent['unexpected'] = replacements[Math.floor(r() * replacements.length)];
  else parent[last] = replacements[Math.floor(r() * replacements.length)];
  return root;
}

describe('the emitted JSON Schema and validate agree', () => {
  const ITERATIONS = Number(process.env['DIFF_ITERATIONS'] ?? 5000);
  const SEED = Number(process.env['FUZZ_SEED'] ?? 0xd1ff);

  test(
    'the emitted JSON Schema, read by an independent minimal evaluator in the test, agrees with validate on 5,000 generated valid and mutated values',
    { timeout: 300_000 },
    () => {
      const r = rng(SEED);
      let accepted = 0;
      let rejected = 0;
      let mutatedAccepted = 0;
      for (let i = 0; i < ITERATIONS; i++) {
        const spec = genSpec(r, 0);
        const schema = build(spec);
        const valid = genValue(r, spec);
        const candidates = [valid, mutate(r, valid)];
        candidates.forEach((value, which) => {
          const { dsl, ref } = agrees(schema, value);
          if (dsl !== ref) {
            throw new Error(
              `iteration ${i}: validate says ${dsl}, the emitted schema says ${ref}\nschema: ${JSON.stringify(toJsonSchema(schema))}\nvalue: ${JSON.stringify(value)}`,
            );
          }
          if (dsl) {
            accepted++;
            if (which === 1) mutatedAccepted++;
          } else rejected++;
        });
      }
      // not vacuous: both outcomes are common, and mutated values are sometimes still valid (a defect in an unknown() part)
      expect(accepted).toBeGreaterThan(ITERATIONS / 2);
      expect(rejected).toBeGreaterThan(ITERATIONS / 5);
      expect(mutatedAccepted).toBeGreaterThan(0);
    },
  );

  test('the evaluator itself rejects what it should (a guard against an evaluator that says yes to everything)', () => {
    const sc = toJsonSchema(
      s.object({ a: s.int({ min: 0, max: 3 }), b: s.optional(s.string({ max: 2 })) }),
    ) as Obj;
    expect(evalSchema(sc, { a: 1 })).toBe(true);
    expect(evalSchema(sc, { a: 4 })).toBe(false);
    expect(evalSchema(sc, { a: 1.5 })).toBe(false);
    expect(evalSchema(sc, { a: 1, b: 'xyz' })).toBe(false);
    expect(evalSchema(sc, { a: 1, c: 1 })).toBe(false);
    expect(evalSchema(sc, {})).toBe(false);
    expect(evalSchema(sc, [])).toBe(false);
    const u = toJsonSchema(s.union('t', { x: s.object({}), y: s.object({ q: s.int() }) })) as Obj;
    expect(evalSchema(u, { t: 'x' })).toBe(true);
    expect(evalSchema(u, { t: 'y', q: 1 })).toBe(true);
    expect(evalSchema(u, { t: 'z' })).toBe(false);
    expect(evalSchema(u, { t: 'y' })).toBe(false);
    expect(() => evalSchema({ type: 'date' }, 1)).toThrow();
  });
});
