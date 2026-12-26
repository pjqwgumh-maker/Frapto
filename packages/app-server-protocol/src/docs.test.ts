// SPDX-License-Identifier: Apache-2.0
// spec/app-server.protocol.md is the contract people read, so it is tested against the definitions the code runs on:
// every method, notification, error code and limit is in it and nothing in it is missing from the code, and every JSON
// example in it validates against the schema it illustrates.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { RPC_ERRORS } from './errors';
import * as limits from './limits';
import { METHODS, SERVER_REQUESTS } from './methods';
import { NOTIFICATIONS, RESERVED_NOTIFICATIONS } from './notifications';
import { toJsonSchema, validate, type Schema } from './schema';

const SPEC = fileURLToPath(new URL('../../../spec/app-server.protocol.md', import.meta.url));
const md = readFileSync(SPEC, 'utf8');
const lines = md.split(/\r?\n/);

/** The rows of the tables directly under the heading `title`, up to the next heading of any level. */
function tableRows(title: string): string[][] {
  let inside = false;
  let fenced = false;
  const rows: string[][] = [];
  for (const line of lines) {
    if (line.startsWith('```')) fenced = !fenced;
    if (fenced) continue;
    const h = /^(#{1,6}) (.*)$/.exec(line);
    if (h) {
      inside = h[2]!.trim() === title ? true : false;
      continue;
    }
    if (inside && line.startsWith('|')) {
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      rows.push(cells);
    }
  }
  return rows;
}
const ticked = (cell: string | undefined): string | undefined =>
  /^`([^`]+)`$/.exec(cell ?? '')?.[1];
const firstNames = (title: string): string[] =>
  tableRows(title)
    .map((r) => ticked(r[0]))
    .filter((n): n is string => n !== undefined);

describe('every name is documented, and every documented name exists', () => {
  test.each([
    ['Client requests', Object.keys(METHODS)],
    ['Server requests', Object.keys(SERVER_REQUESTS)],
    ['Notifications', Object.keys(NOTIFICATIONS)],
    ['Reserved names', [...RESERVED_NOTIFICATIONS]],
  ])('%s', (title, names) => {
    const documented = firstNames(title);
    expect(new Set(documented).size, 'a name is listed twice').toBe(documented.length);
    expect([...documented].sort()).toEqual([...names].sort());
  });

  test('error codes: names and numbers are unique and the document lists exactly the table', () => {
    const rows = tableRows('Errors')
      .filter((r) => ticked(r[0]) !== undefined)
      .map((r) => [Number(ticked(r[0])), ticked(r[1])] as const);
    expect(rows.length).toBeGreaterThan(0);
    const code = Object.entries(RPC_ERRORS);
    expect(new Set(code.map(([n]) => n)).size).toBe(code.length);
    expect(new Set(code.map(([, c]) => c)).size).toBe(code.length);
    for (const [, c] of code) expect(c).toBeLessThan(0);
    expect(new Set(rows.map((r) => r[0])).size).toBe(rows.length);
    expect(new Set(rows.map((r) => r[1])).size).toBe(rows.length);
    expect(rows.map(([n, name]) => `${name}=${n}`).sort()).toEqual(
      code.map(([n, c]) => `${n}=${c}`).sort(),
    );
  });

  test('limits: the document lists exactly the constants of limits.ts, with their values', () => {
    const rows = tableRows('Limits')
      .filter((r) => ticked(r[0]) !== undefined)
      .map((r) => [ticked(r[0])!, Number((r[1] ?? '').replace(/[`_,\s]/g, ''))] as const);
    expect(Object.fromEntries(rows)).toEqual({ ...limits });
    expect(new Set(rows.map((r) => r[0])).size).toBe(rows.length);
  });
});

describe('the examples in the document validate against their schemas', () => {
  interface Example {
    kind: string;
    name: string;
    part: string;
    value: unknown;
    line: number;
  }
  const examples: Example[] = [];
  lines.forEach((line, i) => {
    const m =
      /^<!-- example: (request|server_request|notification) ([A-Za-z.]+) (params|result) -->$/.exec(
        line,
      );
    if (m === null) return;
    expect(lines[i + 1], `line ${i + 1}: the marker is followed by a json fence`).toBe('```json');
    const end = lines.indexOf('```', i + 2);
    examples.push({
      kind: m[1]!,
      name: m[2]!,
      part: m[3]!,
      value: JSON.parse(lines.slice(i + 2, end).join('\n')) as unknown,
      line: i + 1,
    });
  });
  const schemaOf = (e: Example): Schema | undefined => {
    if (e.kind === 'request')
      return METHODS[e.name as keyof typeof METHODS]?.[e.part as 'params' | 'result'];
    if (e.kind === 'server_request')
      return SERVER_REQUESTS[e.name as keyof typeof SERVER_REQUESTS]?.[
        e.part as 'params' | 'result'
      ];
    return e.part === 'params'
      ? NOTIFICATIONS[e.name as keyof typeof NOTIFICATIONS]?.params
      : undefined;
  };

  test('every example names a real message and validates', () => {
    expect(examples.length).toBeGreaterThan(40);
    for (const e of examples) {
      const sc = schemaOf(e);
      expect(sc, `line ${e.line}: ${e.kind} ${e.name} ${e.part} exists`).toBeDefined();
      const r = validate(sc!, e.value);
      expect(
        r.ok,
        `line ${e.line}: ${e.name} ${e.part} ${r.ok ? '' : JSON.stringify(r.issues)}`,
      ).toBe(true);
    }
  });

  test('every message has an example (params and result of a request, params of a notification)', () => {
    const have = new Set(examples.map((e) => `${e.kind} ${e.name} ${e.part}`));
    for (const n of Object.keys(METHODS))
      for (const part of ['params', 'result'])
        expect(have.has(`request ${n} ${part}`), `${n} ${part}`).toBe(true);
    for (const n of Object.keys(SERVER_REQUESTS))
      for (const part of ['params', 'result'])
        expect(have.has(`server_request ${n} ${part}`), `${n} ${part}`).toBe(true);
    for (const n of Object.keys(NOTIFICATIONS))
      expect(have.has(`notification ${n} params`), n).toBe(true);
  });
});

describe('the member tables of the document are the members of the schema', () => {
  type Obj = { properties?: Record<string, unknown>; required?: string[] };
  /** The members a table cell names: backticked words that are not inside (), {} or [] (those are sub-members, values or prose). */
  const named = (cell: string): string[] => {
    let flat = cell;
    for (;;) {
      const next = flat.replace(/\([^()]*\)|\{[^{}]*\}|\[[^[\]]*\]/g, '');
      if (next === flat) break;
      flat = next;
    }
    return [...flat.matchAll(/`([A-Za-z][A-Za-z0-9]*)\??\s*`/g)].map((m) => m[1]!);
  };
  const sameMembers = (what: string, cell: string, schema: Schema, skip: string[] = []): void => {
    const sc = toJsonSchema(schema) as unknown as Obj;
    const props = Object.keys(sc.properties ?? {}).filter((p) => !skip.includes(p));
    const required = (sc.required ?? []).filter((p) => !skip.includes(p));
    const got = named(cell);
    for (const g of got)
      expect(
        props,
        `${what}: the document names \`${g}\`, the schema has no such member`,
      ).toContain(g);
    for (const r of required)
      expect(got, `${what}: the schema requires \`${r}\`, the document does not name it`).toContain(
        r,
      );
  };

  test('client requests: the Params and Result cells name members that exist, and every required one', () => {
    for (const r of tableRows('Client requests')) {
      const name = ticked(r[0]);
      if (name === undefined) continue;
      const def = METHODS[name as keyof typeof METHODS];
      sameMembers(`${name} params`, r[1] ?? '', def.params);
      // "as session.start, and transcript": the result of the other method plus the named ones
      const asOther = /^as `([a-z.]+)`/.exec(r[2] ?? '');
      if (asOther !== null) {
        const other = toJsonSchema(
          METHODS[asOther[1]! as keyof typeof METHODS].result,
        ) as unknown as Obj;
        const cell = `${(r[2] ?? '').replace(/^as `[a-z.]+`,?/, '')} ${(other.required ?? []).map((n) => `\`${n}\``).join(' ')}`;
        sameMembers(`${name} result`, cell, def.result);
      } else sameMembers(`${name} result`, r[2] ?? '', def.result);
    }
  });

  test('server requests', () => {
    for (const r of tableRows('Server requests')) {
      const name = ticked(r[0]);
      if (name === undefined) continue;
      const def = SERVER_REQUESTS[name as keyof typeof SERVER_REQUESTS];
      sameMembers(`${name} params`, r[1] ?? '', def.params);
      sameMembers(`${name} result`, r[2] ?? '', def.result);
    }
  });

  test('notifications: the Main members cell names members that exist and every required one (sessionId and seq are common)', () => {
    for (const r of tableRows('Notifications')) {
      const name = ticked(r[0]);
      if (name === undefined || !(name in NOTIFICATIONS)) continue;
      sameMembers(name, r[2] ?? '', NOTIFICATIONS[name as keyof typeof NOTIFICATIONS].params, [
        'sessionId',
        'seq',
      ]);
    }
  });
});

describe('what the document promises', () => {
  const flat = md.replace(/\s+/g, ' ');

  test('it says v1 is a draft until Desktop 4b implements it', () => {
    expect(flat).toMatch(/draft until Frapto Desktop \(Phase 4b\) implements it/i);
    expect(flat).toMatch(/may still break/i);
  });

  test('deniedCount is defined the one way the loop and docs/cli.md define it', () => {
    expect(flat).toMatch(
      /counts every call the agent loop did not run: a refusal by the permission rules, a rejected approval, a call with invalid arguments or an unknown tool name/,
    );
  });

  test('it states the rules a client and a server must keep', () => {
    for (const rule of [
      /initialize.*-32001/,
      /unsupported major version.*-32002/i,
      /must not escape .{0,40}a second time/i,
      /never a token|no token|no secret/i,
      /approve_always.{0,200}canRemember/i,
      /session\.undo.{0,300}names? the paths/i,
      /unknown notification.{0,80}ignore/i,
      /tool\.output\.delta.{0,120}future/i,
      /UTF-8 bytes/,
    ])
      expect(flat).toMatch(rule);
  });
});
