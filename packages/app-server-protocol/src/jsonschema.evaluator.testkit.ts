// SPDX-License-Identifier: Apache-2.0
// An independent, minimal evaluator of the documented JSON Schema subset (the vocabulary of `JSON_SCHEMA_KEYWORDS`),
// written without sharing code with schema.ts: the second opinion tests use to check that an emitted schema means what
// `validate` means. It is not an ajv: this workspace has no JSON Schema validator among its dev dependencies. A schema
// that leaves the vocabulary makes it throw, loudly. Only *.test.ts files import it.

export type J = null | boolean | number | string | J[] | { [k: string]: J };
export type Obj = { [k: string]: J };

/** What JSON can carry: no lone surrogate (in a string or a key) and no NaN or Infinity. JSON Schema has no way to say it. */
export function representable(v: unknown): boolean {
  if (typeof v === 'string')
    return !/[\ud800-\udfff]/.test(v.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''));
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(representable);
  if (v !== null && typeof v === 'object')
    return Object.entries(v).every(([k, x]) => representable(k) && representable(x));
  return true;
}

export function evalSchema(sc: Obj, v: unknown): boolean {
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
