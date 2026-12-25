// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { validateArgs } from './schema.js';
import { ToolRegistry } from './registry.js';
import type { Tool } from '../types.js';

const schema = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    count: { type: 'integer' },
    ratio: { type: 'number' },
    flag: { type: 'boolean' },
    mode: { enum: ['read', 'write', 1, null] },
    tags: { type: 'array', items: { type: 'string' } },
    opts: {
      type: 'object',
      properties: { depth: { type: 'integer' } },
      required: ['depth'],
      additionalProperties: false,
    },
    either: { type: ['string', 'null'] },
  },
  required: ['path'],
  additionalProperties: false,
};

describe('validateArgs (JSON schema, the small part tools use)', () => {
  it('accepts arguments that fit', () => {
    expect(
      validateArgs(schema, {
        path: 'a',
        count: 3,
        ratio: 0.5,
        flag: false,
        mode: 'read',
        tags: ['x', 'y'],
        opts: { depth: 2 },
        either: null,
      }),
    ).toBeUndefined();
    expect(validateArgs(schema, { path: 'a', mode: null })).toBeUndefined();
  });

  it('reports a missing required argument', () => {
    expect(validateArgs(schema, {})).toBe('argument "path" is required');
    expect(validateArgs(schema, { path: 'a', opts: {} })).toBe('argument "opts.depth" is required');
  });

  it('reports a wrong type, naming what was given', () => {
    expect(validateArgs(schema, { path: 3 })).toBe('argument "path" must be a string (got number)');
    expect(validateArgs(schema, { path: 'a', count: 1.5 })).toBe(
      'argument "count" must be an integer (got number)',
    );
    expect(validateArgs(schema, { path: 'a', flag: 'yes' })).toBe(
      'argument "flag" must be a boolean (got string)',
    );
    expect(validateArgs(schema, { path: 'a', tags: 'x' })).toBe(
      'argument "tags" must be an array (got string)',
    );
    expect(validateArgs(schema, { path: 'a', tags: ['x', 2] })).toBe(
      'argument "tags[1]" must be a string (got number)',
    );
    expect(validateArgs(schema, { path: 'a', opts: [] })).toBe(
      'argument "opts" must be an object (got array)',
    );
    expect(validateArgs(schema, { path: 'a', either: 1 })).toBe(
      'argument "either" must be a string or null (got number)',
    );
    expect(validateArgs(schema, { path: 'a', ratio: Number.NaN })).toMatch(
      /"ratio" must be a number/,
    );
  });

  it('reports a value outside the enum', () => {
    expect(validateArgs(schema, { path: 'a', mode: 'delete' })).toBe(
      'argument "mode" must be one of: "read", "write", 1, null',
    );
  });

  it('reports unknown arguments only when additionalProperties is false', () => {
    expect(validateArgs(schema, { path: 'a', nope: 1 })).toBe('unknown argument "nope"');
    expect(validateArgs(schema, { path: 'a', opts: { depth: 1, x: 1 } })).toBe(
      'unknown argument "opts.x"',
    );
    expect(validateArgs({ type: 'object', properties: {} }, { anything: 1 })).toBeUndefined();
  });

  it('does not let a model-chosen key or value break the message (length and characters are bounded)', () => {
    const msg = validateArgs(schema, { path: 'a', ['x\n\u001b[2J'.repeat(100)]: 1 })!;
    expect(msg.length).toBeLessThan(200);
    expect(msg).not.toMatch(/[\n\u001b]/);
  });

  it('ignores what it does not know (anyOf, $ref, patterns...) instead of refusing: the tool parses the rest', () => {
    expect(
      validateArgs({ type: 'object', anyOf: [{}], properties: { a: { $ref: '#/x' } } }, { a: 1 }),
    ).toBeUndefined();
    expect(validateArgs({}, 5)).toBeUndefined();
    expect(validateArgs(null as never, {})).toBeUndefined();
  });

  it('a hostile schema cannot make it recurse forever', () => {
    const deep: Record<string, unknown> = { type: 'object' };
    let cur = deep;
    for (let i = 0; i < 1000; i++) {
      const next: Record<string, unknown> = { type: 'object' };
      cur.properties = { a: next };
      cur = next;
    }
    let value: Record<string, unknown> = {};
    const root = value;
    for (let i = 0; i < 1000; i++) {
      const n: Record<string, unknown> = {};
      value.a = n;
      value = n;
    }
    expect(() => validateArgs(deep, root)).not.toThrow();
  });
});

const tool = (over: Partial<Tool> = {}): Tool => ({
  name: 'x',
  description: 'x',
  parameters: schema,
  kind: 'read',
  trust: 'local',
  parse: (a) => a,
  describe: async () => ({ summary: 'x', paths: [] }),
  run: async () => ({ content: '' }),
  ...over,
});

describe('ToolRegistry: parameters and validateArgs', () => {
  it('keeps its own copy of the parameters: changing the tool or a returned spec later changes nothing', () => {
    const t = tool({ parameters: structuredClone(schema) });
    const r = new ToolRegistry([t]);
    (t.parameters as Record<string, unknown>).required = [];
    const spec = r.specs()[0]!;
    (spec.parameters as Record<string, unknown>).required = [];
    expect(r.specs()[0]!.parameters).toEqual(schema);
    expect(r.validateArgs('x', {})).toBe('argument "path" is required');
  });

  it('refuses parameters that are not a JSON object schema', () => {
    for (const parameters of [
      null,
      'x',
      [],
      { type: 'string' },
      {},
      { type: 'object', f: () => 1 },
    ]) {
      expect(() => new ToolRegistry([tool({ parameters: parameters as never })])).toThrow(
        TypeError,
      );
    }
  });

  it('validateArgs of an unknown tool says nothing (the loop reports unknown tools itself)', () => {
    expect(new ToolRegistry([tool()]).validateArgs('nope', {})).toBeUndefined();
  });

  it('the reserved placeholder name is the one relay-client exports', async () => {
    const { INVALID_TOOL_NAME } = await import('@frapto/relay-client');
    expect(() => new ToolRegistry([tool({ name: INVALID_TOOL_NAME })])).toThrow(TypeError);
  });
});
