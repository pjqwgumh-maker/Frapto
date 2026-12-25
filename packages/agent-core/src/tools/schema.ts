// SPDX-License-Identifier: Apache-2.0
//
// The small part of JSON Schema the tools' `parameters` use, checked against the arguments the model sent
// BEFORE a tool's own `parse` sees them: `type`, `required`, `properties`, `additionalProperties: false`,
// `enum` and `items`. Anything else in a schema (anyOf, $ref, patterns, ranges...) is ignored: the tool's
// `parse` stays the real validator, this only makes sure the schema the model was shown and what is accepted
// cannot drift apart on the basics. Returns the first problem as a short text safe to show the model, or
// undefined when the arguments fit.

const MAX_DEPTH = 32;
const MAX_ENUM_LISTED = 20;
const MAX_NAME_CHARS = 40;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A model-chosen key in a message: bounded and free of anything that could end the line or the quote. */
function nameOf(s: string): string {
  const cleaned = s.replace(/[^\x20-\x7e]/g, '?').replace(/"/g, "'");
  return cleaned.length > MAX_NAME_CHARS ? `${cleaned.slice(0, MAX_NAME_CHARS)}...` : cleaned;
}

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function matches(type: string, v: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof v === 'string';
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'null':
      return v === null;
    case 'array':
      return Array.isArray(v);
    case 'object':
      return isObject(v);
    default:
      return true; // a type this does not know: not its business
  }
}

function article(type: string): string {
  return type === 'integer' || type === 'array' || type === 'object' ? `an ${type}` : `a ${type}`;
}

function describeValue(v: unknown): string {
  return typeof v === 'string' ? JSON.stringify(nameOf(v)) : String(v);
}

function check(schema: unknown, value: unknown, path: string, depth: number): string | undefined {
  if (!isObject(schema) || depth > MAX_DEPTH) return undefined;
  const label = path === '' ? 'the arguments' : `argument "${path}"`;

  const type = schema.type;
  const types = typeof type === 'string' ? [type] : Array.isArray(type) ? type : [];
  const known = types.filter((t): t is string => typeof t === 'string');
  if (known.length > 0 && !known.some((t) => matches(t, value))) {
    const wanted =
      article(known[0]!) +
      known
        .slice(1)
        .map((t) => ` or ${t}`)
        .join('');
    return `${label} must be ${wanted} (got ${typeName(value)})`;
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const ok = schema.enum.some((e) => e === value);
    if (!ok) {
      const listed = schema.enum.slice(0, MAX_ENUM_LISTED).map(describeValue).join(', ');
      return `${label} must be one of: ${listed}`;
    }
  }

  if (
    isObject(value) &&
    (isObject(schema.properties) ||
      schema.required !== undefined ||
      schema.additionalProperties === false)
  ) {
    const props = isObject(schema.properties) ? schema.properties : {};
    const at = (key: string): string => (path === '' ? nameOf(key) : `${path}.${nameOf(key)}`);
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !Object.hasOwn(value, key))
          return `argument "${at(key)}" is required`;
      }
    }
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(props, key)) {
        const bad = check(props[key], value[key], at(key), depth + 1);
        if (bad !== undefined) return bad;
      } else if (schema.additionalProperties === false) {
        return `unknown argument "${at(key)}"`;
      }
    }
  }

  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length; i++) {
      const bad = check(schema.items, value[i], `${path === '' ? '' : path}[${i}]`, depth + 1);
      if (bad !== undefined) return bad;
    }
  }
  return undefined;
}

export function validateArgs(schema: unknown, args: unknown): string | undefined {
  return check(schema, args, '', 0);
}
