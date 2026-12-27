// SPDX-License-Identifier: Apache-2.0
// spec/app-server.protocol.md is the contract people read, so it is tested against the definitions the code runs on:
// every method, notification, error code and limit is in it and nothing in it is missing from the code, and every JSON
// example in it validates against the schema it illustrates.
import { existsSync, readFileSync } from 'node:fs';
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

// ---- Task 17: the user guide, the follow-ups document, CLAUDE.md and the README --------------------------------------

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel: string): string => readFileSync(`${REPO}${rel}`, 'utf8');
const squash = (t: string): string => t.replace(/\s+/g, ' ');
/** The text under the heading `title` (any level) up to the next heading of the same or a higher level. */
function section(text: string, title: string): string {
  const ls = text.split(/\r?\n/);
  let level = 0;
  const out: string[] = [];
  let fenced = false;
  for (const line of ls) {
    if (line.startsWith('```')) fenced = !fenced;
    const h = fenced ? null : /^(#{1,6}) (.*)$/.exec(line);
    if (h) {
      if (level === 0 && h[2]!.trim() === title) {
        level = h[1]!.length;
        continue;
      }
      if (level !== 0 && h[1]!.length <= level) break;
    }
    if (level !== 0) out.push(line);
  }
  return out.join('\n');
}

describe('docs/cli.md says how to run app-server, how to build a client, and where it stops', () => {
  const cli = read('docs/cli.md');
  const app = squash(section(cli, 'App-server process'));
  const security = squash(section(cli, 'Security model and limits'));

  test('the section has the entries a Desktop developer looks for', () => {
    expect(app.length).toBeGreaterThan(500);
    for (const h of ['Starting it', 'Writing a client', 'Security of the app-server'])
      expect(section(cli, 'App-server process'), `heading "${h}"`).toContain(`### ${h}`);
  });

  test('it points to the protocol specification and the generated schema', () => {
    expect(app).toContain('spec/app-server.protocol.md');
    expect(app).toContain('spec/app-server.schema.json');
    expect(app).toContain('pnpm gen:appserver');
  });

  test('it tells a client developer: implement a Transport, an approval handler is required, warnings are in the CLI language, session.send answers before the notifications', () => {
    expect(app).toMatch(/implement(s)? a `Transport`/);
    expect(app).toMatch(/approval handler is required/i);
    expect(app).toMatch(/warnings? .{0,60}in the language of the CLI/i);
    expect(app).toMatch(/`session\.send` .{0,80}answers? (first|before)/i);
  });

  test('it states the limits instead of hiding them', () => {
    // approval is never automatic
    expect(app).toMatch(/approval is never automatic/i);
    // SIGKILL can leave child processes
    expect(app).toMatch(/SIGKILL.{0,200}(keep running|can stay|may stay|survive)/i);
    // the bun binary is not verified
    expect(app).toMatch(/`bun` (single-file )?binary.{0,80}UNVERIFIED/i);
    // clean NODE_OPTIONS
    expect(app).toMatch(/clean `NODE_OPTIONS`/);
    // per-method timeouts of the client
    expect(app).toMatch(/per-method timeouts?/i);
    expect(app).toMatch(/`session\.compact`.{0,200}180 s/);
    // trust.grant is off unless the person switches it on
    expect(app).toMatch(/`trust\.grant` is disabled by default/);
    expect(app).toContain('allow_trust_grant');
  });

  test('the security model lists what an app-server adds', () => {
    expect(security).toMatch(/app-server/i);
    expect(security).toMatch(/approval is never automatic/i);
    expect(security).toMatch(/SIGKILL/);
    expect(security).toMatch(/`trust\.grant` is disabled by default/);
    expect(security).toMatch(/bun.{0,60}UNVERIFIED/i);
  });
});

describe('the follow-ups document of Phase 3b-1', () => {
  const REL = 'docs/superpowers/plans/2026-12-26-frapto-cli-phase-3b-1-followups.md';
  const exists = existsSync(`${REPO}${REL}`);
  const fu = exists ? read(REL) : '';

  test('it exists and has its seven parts', () => {
    expect(exists, `${REL} exists`).toBe(true);
    for (const h of [
      '1. Automatic verification',
      '2. Manual acceptance',
      '3. Relay findings',
      '4. UNVERIFIED',
      '5. Carried over',
      '6. Open minors of the reviews',
      '7. Review Focus to tests',
    ])
      expect(fu, `heading "${h}"`).toMatch(new RegExp(`^## ${h.replace('.', '\\.')}`, 'm'));
  });

  test('the manual acceptance list is for the person: every box is empty', () => {
    const boxes = section(fu, '2. Manual acceptance (for the person; nothing here has been done)')
      .split('\n')
      .filter((l) => /^- \[[ xX]\]/.test(l));
    expect(boxes.length).toBeGreaterThanOrEqual(10);
    expect(boxes.filter((l) => !l.startsWith('- [ ]'))).toEqual([]);
    const all = boxes.join(' ');
    for (const need of [
      /ja.*NO_COLOR/s,
      /IME.*tmux/s,
      /keychain/i,
      /compaction quality|quality of the compaction/i,
      /Windows/,
      /macOS/,
      /Tauri/,
      /bun/,
    ])
      expect(all).toMatch(need);
  });

  test('the UNVERIFIED part names what was never run', () => {
    const u = squash(section(fu, '4. UNVERIFIED (never run here)'));
    for (const need of [/Windows/, /macOS/, /Tauri/, /real provider/i, /`bun`/, /cli\.yml/])
      expect(u).toMatch(need);
  });

  test('the Relay findings are carried over from the plan', () => {
    const r = squash(section(fu, '3. Relay findings'));
    for (const need of [/context window/i, /`usage`/, /client keys/i, /`pid`/])
      expect(r).toMatch(need);
  });

  test('every Review Focus item (1-13) maps to tests that exist: the file exists and the title is in it', () => {
    const rows = section(fu, '7. Review Focus to tests')
      .split('\n')
      .filter((l) => l.startsWith('|'))
      .map((l) =>
        l
          .split('|')
          .slice(1, -1)
          .map((c) => c.trim()),
      )
      .filter((c) => /^\d+$/.test(c[0] ?? ''));
    const covered = new Set<number>();
    for (const [n, file, title] of rows) {
      const f = /^`([^`]+)`$/.exec(file ?? '')?.[1];
      const t = /^`([^`]+)`$/.exec(title ?? '')?.[1];
      expect(f, `row ${n}: file in backticks`).toBeDefined();
      expect(t, `row ${n}: title in backticks`).toBeDefined();
      expect(existsSync(`${REPO}${f!}`), `row ${n}: ${f} exists`).toBe(true);
      expect(read(f!), `row ${n}: "${t}" is in ${f}`).toContain(t!);
      covered.add(Number(n));
    }
    for (let i = 1; i <= 13; i++) expect(covered.has(i), `Review Focus ${i} has a test`).toBe(true);
  });

  test('it does not call anything verified that was not run: the verdict words are tied to a command result', () => {
    expect(fu).toMatch(/not run|NOT run|UNVERIFIED/);
    expect(fu).not.toMatch(/\bverified on (Windows|macOS)\b/i);
  });
});

describe('CLAUDE.md and the README know about app-server', () => {
  test('CLAUDE.md: commands, layout and the current plan', () => {
    const c = read('CLAUDE.md');
    expect(c).toContain('pnpm gen:appserver:check');
    expect(c).toContain('packages/app-server-protocol');
    expect(c).toContain('packages/app-server-client');
    expect(c).toContain('2026-12-26-frapto-cli-phase-3b-1.md');
    expect(c).toContain('2026-12-26-frapto-cli-phase-3b-1-followups.md');
    expect(c).toContain('spec/app-server.protocol.md');
  });
  test('README: one line that links the guide and the protocol', () => {
    const r = read('README.md');
    expect(r).toMatch(/app-server/);
    expect(r).toContain('spec/app-server.protocol.md');
  });
});

describe('the SIGKILL limit is stated without a false mitigation', () => {
  test('no document tells a client to kill a process group to reach the shell children', () => {
    for (const rel of ['docs/cli.md', 'spec/app-server.protocol.md']) {
      const t = squash(read(rel));
      expect(t, rel).not.toMatch(/kill (that|the) group/i);
      expect(t, rel).not.toMatch(/process group of its own/i);
    }
    expect(squash(read('docs/cli.md'))).toMatch(
      /own session.{0,120}group kill (does not|cannot) reach/i,
    );
  });
  test('the spec covers every text a client displays and the flood and compaction-cancel limits', () => {
    const t = squash(read('spec/app-server.protocol.md'));
    expect(t).toMatch(
      /never as markup: this covers `message\.delta`.{0,200}`summary`.{0,200}`warnings`/i,
    );
    expect(t).toMatch(/memory-bounded.{0,40}not CPU-bounded/i);
    expect(t).toMatch(/interrupted compaction answers.{0,40}`failed`.{0,120}cannot be told apart/i);
  });
});
