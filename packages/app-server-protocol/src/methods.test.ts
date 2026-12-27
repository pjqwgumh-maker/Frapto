// SPDX-License-Identifier: Apache-2.0
// The method and notification tables of protocol v1: what is defined, how strictly, how big, and what can never be in it.
import { describe, expect, expectTypeOf, test } from 'vitest';
import { evalSchema, representable, type Obj } from './jsonschema.evaluator.testkit';
import { RPC_ERRORS } from './errors';
import { MAX_LINE_BYTES_IN, MAX_LINE_BYTES_OUT, MAX_SEND_TEXT_BYTES } from './limits';
import {
  METHODS,
  PROTOCOL_VERSION,
  SERVER_REQUESTS,
  SUPPORTED_PROTOCOL_VERSIONS,
  clientMethodSpecs,
  isSendTextWithinLimit,
  negotiateVersion,
  serverMethodSpecs,
  utf8ByteLength,
  type MethodParams,
  type MethodResult,
} from './methods';
import {
  NOTIFICATIONS,
  RESERVED_NOTIFICATIONS,
  clientNotificationSpecs,
  type NotificationParams,
} from './notifications';
import {
  METHOD_SAMPLES,
  NOTIFICATION_SAMPLES,
  SERVER_REQUEST_SAMPLES,
  SID,
} from './protocol.samples.testkit';
import { RpcPeer, type PeerClock } from './jsonrpc';
import { toJsonSchema, unknownPaths, validate, type Schema } from './schema';

const json = (sc: Schema): Obj => toJsonSchema(sc) as Obj;
const clientOriginated: [string, Schema][] = [
  ...Object.entries(METHODS).map(([n, d]): [string, Schema] => [`${n} params`, d.params]),
  ...Object.entries(SERVER_REQUESTS).map(([n, d]): [string, Schema] => [`${n} result`, d.result]),
];
const serverOriginated: [string, Schema][] = [
  ...Object.entries(METHODS).map(([n, d]): [string, Schema] => [`${n} result`, d.result]),
  ...Object.entries(SERVER_REQUESTS).map(([n, d]): [string, Schema] => [`${n} params`, d.params]),
  ...Object.entries(NOTIFICATIONS).map(([n, d]): [string, Schema] => [`${n} params`, d.params]),
];

/** Every object node of an emitted schema, with its path. */
function objectNodes(node: Obj, path = ''): { path: string; node: Obj }[] {
  const out: { path: string; node: Obj }[] = [];
  if (node['type'] === 'object') out.push({ path, node });
  for (const [k, v] of Object.entries((node['properties'] ?? {}) as Record<string, Obj>))
    out.push(...objectNodes(v, `${path}/${k}`));
  if (node['items'] !== undefined) out.push(...objectNodes(node['items'] as Obj, `${path}/*`));
  for (const [i, v] of ((node['oneOf'] ?? []) as Obj[]).entries())
    out.push(...objectNodes(v, `${path}/#${i}`));
  return out;
}
/** Every property name of an emitted schema. */
function propertyNames(node: Obj): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries((node['properties'] ?? {}) as Record<string, Obj>))
    out.push(k, ...propertyNames(v));
  if (node['items'] !== undefined) out.push(...propertyNames(node['items'] as Obj));
  for (const v of (node['oneOf'] ?? []) as Obj[]) out.push(...propertyNames(v));
  return out;
}

describe('the tables', () => {
  test('every method has a params and a result schema and a unique name', () => {
    const names = [...Object.values(METHODS), ...Object.values(SERVER_REQUESTS)].map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    for (const d of [...Object.values(METHODS), ...Object.values(SERVER_REQUESTS)]) {
      expect(json(d.params)['type'], d.name).toBe('object');
      expect(json(d.result)['type'], d.name).toBe('object');
      expect(d.name).toMatch(/^[a-z]+(\.[A-Za-z]+)?$/);
    }
    for (const [name, d] of Object.entries(METHODS)) {
      expect(d.name).toBe(name);
      expect(d.kind).toBe('request');
    }
    for (const [name, d] of Object.entries(SERVER_REQUESTS)) {
      expect(d.name).toBe(name);
      expect(d.kind).toBe('server_request');
    }
    expect(Object.keys(METHODS)).toEqual([
      'initialize',
      'shutdown',
      'session.start',
      'session.resume',
      'session.list',
      'session.send',
      'session.interrupt',
      'session.undo',
      'session.compact',
      'session.setApproval',
      'session.setRoute',
      'session.close',
      'config.get',
      'trust.get',
      'trust.grant',
    ]);
    expect(Object.keys(SERVER_REQUESTS)).toEqual(['approval.request']);
  });

  test('every notification names its session and carries a per-session sequence number', () => {
    expect(Object.keys(NOTIFICATIONS).sort()).toEqual(
      [
        'approval.cancelled',
        'approval.resolved',
        'compaction.completed',
        'compaction.failed',
        'compaction.started',
        'message.completed',
        'mcp.status',
        'message.delta',
        'relay.meta',
        'session.closed',
        'session.warning',
        'tool.completed',
        'tool.proposed',
        'turn.completed',
        'turn.error',
        'turn.retrying',
        'turn.started',
      ].sort(),
    );
    for (const [name, d] of Object.entries(NOTIFICATIONS)) {
      expect(d.name).toBe(name);
      const sc = json(d.params);
      expect(Object.keys(sc['properties'] as object), name).toEqual(
        expect.arrayContaining(['sessionId', 'seq']),
      );
      expect(sc['required'], name).toEqual(expect.arrayContaining(['sessionId', 'seq']));
      expect((sc['properties'] as Record<string, Obj>)['seq'], name).toMatchObject({
        type: 'integer',
        minimum: 1,
      });
    }
  });

  test('tool.output.delta is reserved: named, not defined', () => {
    expect([...RESERVED_NOTIFICATIONS]).toEqual(['tool.output.delta']);
    expect(Object.keys(NOTIFICATIONS)).not.toContain('tool.output.delta');
  });

  test('params schemas are closed and server-originated schemas are open', () => {
    for (const [what, sc] of clientOriginated) {
      for (const { path, node } of objectNodes(json(sc)))
        expect(node['additionalProperties'], `${what} ${path}`).toBe(false);
    }
    for (const [what, sc] of serverOriginated) {
      for (const { path, node } of objectNodes(json(sc)))
        expect(node['additionalProperties'], `${what} ${path}`).toBe(true);
    }
  });

  test('no schema uses unknown() except the documented places (there are none)', () => {
    const documented: Record<string, string[]> = {};
    for (const [what, sc] of [...clientOriginated, ...serverOriginated])
      expect(unknownPaths(sc), what).toEqual(documented[what] ?? []);
  });

  test('every message is bounded: its worst case fits one line', () => {
    // string: 6 bytes a character at worst (a control character is written \u00XX), arrays by maxItems, objects by what they name.
    const size = (n: Obj): number => {
      if (n['oneOf'] !== undefined) return Math.max(...(n['oneOf'] as Obj[]).map(size));
      if ('const' in n) return JSON.stringify(n['const']).length;
      if ('enum' in n) return Math.max(...(n['enum'] as string[]).map((v) => v.length + 2));
      switch (n['type']) {
        case 'null':
          return 4;
        case 'boolean':
          return 5;
        case 'integer':
          return 17;
        case 'number':
          return 25;
        case 'string':
          return n['maxLength'] === undefined ? Infinity : (n['maxLength'] as number) * 6 + 2;
        case 'array':
          return n['maxItems'] === undefined
            ? Infinity
            : 2 + (n['maxItems'] as number) * (size(n['items'] as Obj) + 1);
        case 'object': {
          let total = 2;
          for (const [k, v] of Object.entries((n['properties'] ?? {}) as Record<string, Obj>))
            total += k.length * 6 + 4 + size(v);
          return total;
        }
        default:
          return Infinity; // unknown(): no bound
      }
    };
    const ENVELOPE = 64 * 1024;
    for (const [what, sc] of clientOriginated) {
      const bytes = size(json(sc));
      if (what === 'session.send params') {
        // the text is bounded by MAX_SEND_TEXT_BYTES and, before that, by the line itself (limits.ts says so)
        const text = (json(sc)['properties'] as Record<string, Obj>)['text']!;
        expect(text['maxLength']).toBe(MAX_SEND_TEXT_BYTES);
        expect(bytes - MAX_SEND_TEXT_BYTES * 6).toBeLessThan(ENVELOPE);
      } else {
        expect(bytes, what).toBeLessThanOrEqual(MAX_LINE_BYTES_IN - ENVELOPE);
      }
    }
    for (const [what, sc] of serverOriginated)
      expect(size(json(sc)), what).toBeLessThanOrEqual(MAX_LINE_BYTES_OUT - ENVELOPE);
  });
});

describe('every message of the samples is valid, and the independent evaluator agrees', () => {
  const all: [string, Schema, unknown][] = [
    ...Object.entries(METHOD_SAMPLES).flatMap(([n, s]): [string, Schema, unknown][] => [
      [`${n} params`, METHODS[n as keyof typeof METHODS].params, s.params],
      [`${n} result`, METHODS[n as keyof typeof METHODS].result, s.result],
    ]),
    ...Object.entries(SERVER_REQUEST_SAMPLES).flatMap(([n, s]): [string, Schema, unknown][] => [
      [`${n} params`, SERVER_REQUESTS[n as keyof typeof SERVER_REQUESTS].params, s.params],
      [`${n} result`, SERVER_REQUESTS[n as keyof typeof SERVER_REQUESTS].result, s.result],
    ]),
    ...Object.entries(NOTIFICATION_SAMPLES).map(([n, p]): [string, Schema, unknown] => [
      `${n} params`,
      NOTIFICATIONS[n as keyof typeof NOTIFICATIONS].params,
      p,
    ]),
  ];

  test('there is a sample for every message', () => {
    expect(Object.keys(METHOD_SAMPLES).sort()).toEqual(Object.keys(METHODS).sort());
    expect(Object.keys(SERVER_REQUEST_SAMPLES).sort()).toEqual(Object.keys(SERVER_REQUESTS).sort());
    expect(Object.keys(NOTIFICATION_SAMPLES).sort()).toEqual(Object.keys(NOTIFICATIONS).sort());
  });

  test.each(all)('%s', (_what, schema, sample) => {
    expect(validate(schema, sample).ok).toBe(true);
    expect(evalSchema(json(schema), sample)).toBe(true);
  });

  test('a defect in a sample is judged the same by both (extra key, missing key, wrong type)', () => {
    let judged = 0;
    for (const [what, schema, sample] of all) {
      if (typeof sample !== 'object' || sample === null) continue;
      const obj = sample as Record<string, unknown>;
      const mutants: unknown[] = [{ ...obj, zz_extra: 1 }, [], null];
      for (const k of Object.keys(obj)) {
        const rest = Object.fromEntries(Object.entries(obj).filter(([name]) => name !== k));
        mutants.push(
          rest,
          { ...obj, [k]: 12345.5 },
          { ...obj, [k]: null },
          { ...obj, [k]: 'x'.repeat(524_289) },
        );
      }
      for (const m of mutants) {
        const dsl = validate(schema, m).ok;
        const ref = representable(m) && evalSchema(json(schema), m);
        expect(dsl, what).toBe(ref);
        judged++;
      }
    }
    expect(judged).toBeGreaterThan(500);
  });

  test('a client request with a key the schema does not name is refused; a server message with one is kept', () => {
    expect(
      validate(METHODS['session.send'].params, { sessionId: SID, text: 'x', extra: 1 }).ok,
    ).toBe(false);
    const withExtra = { ...(NOTIFICATION_SAMPLES['turn.started'] as object), future: { a: 1 } };
    const r = validate(NOTIFICATIONS['turn.started'].params, withExtra);
    expect(r.ok).toBe(true);
    expect(r.ok && (r.value as Record<string, unknown>)['future']).toEqual({ a: 1 });
  });
});

describe('what a client may send is narrow', () => {
  const p = (name: keyof typeof METHODS): Schema => METHODS[name].params;

  test('a session id is the unguessable format: s_ and 16 base32 characters', () => {
    const ok = (id: string): boolean =>
      validate(p('session.send'), { sessionId: id, text: 'x' }).ok;
    expect(ok(SID)).toBe(true);
    for (const bad of [
      '',
      'latest',
      's_abcdefghijklmno',
      's_abcdefghijklmnopq',
      's_ABCDEFGHIJKLMNOP',
      's_abcdefghijklmn01',
      's_abcdefghijklmn!p',
      'x_abcdefghijklmnop',
      's_abcdefghijklmnop\n',
      '../../etc/passwd',
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  test("session.resume takes a session id or 'latest' and nothing else", () => {
    const ok = (id: string): boolean =>
      validate(p('session.resume'), { cwd: '/p', sessionId: id }).ok;
    expect(ok('latest')).toBe(true);
    expect(ok(SID)).toBe(true);
    for (const bad of ['Latest', 'latest ', 'all', 's_', ''])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  test('cwd is an absolute path without NUL', () => {
    const ok = (cwd: string): boolean => validate(p('session.list'), { cwd }).ok;
    for (const good of ['/', '/home/u/p', 'C:\\Users\\u\\p', 'D:/p', '\\\\server\\share\\p'])
      expect(ok(good), good).toBe(true);
    for (const bad of [
      '',
      'relative/path',
      './p',
      '~/p',
      '/p\0x',
      'file:///p',
      ' /p',
      '/' + 'a'.repeat(1030),
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  test('the approval decision has exactly three values and the answer has no other member', () => {
    const r = SERVER_REQUESTS['approval.request'].result;
    for (const d of ['approve', 'reject', 'approve_always'])
      expect(validate(r, { decision: d }).ok, d).toBe(true);
    for (const bad of ['denied', 'allow', 'yes', 'always', 'APPROVE', '', true, 1, null])
      expect(validate(r, { decision: bad }).ok, JSON.stringify(bad)).toBe(false);
    for (const extra of [
      'auto',
      'autoApprove',
      'remember',
      'preapprove',
      'always',
      'mode',
      'token',
    ])
      expect(validate(r, { decision: 'approve', [extra]: true }).ok, extra).toBe(false);
    expect(validate(r, {}).ok).toBe(false);
    const names = propertyNames(json(SERVER_REQUESTS['approval.request'].result));
    expect(names).toEqual(['decision']);
  });

  test('full-auto needs an explicit confirmFullAuto field, and no method pre-approves anything', () => {
    for (const n of ['session.start', 'session.resume', 'session.setApproval'] as const) {
      const props = json(METHODS[n].params)['properties'] as Record<string, Obj>;
      expect(props['confirmFullAuto'], n).toEqual({ type: 'boolean' });
      expect(json(METHODS[n].params)['required'] as string[], n).not.toContain('confirmFullAuto');
    }
    const forbidden =
      /(auto)?approve(d|all)?$|preapprov|allowAll|yolo|skipPermission|bypass|alwaysAllow|trustAll/i;
    for (const [what, sc] of [...clientOriginated, ...serverOriginated])
      for (const name of propertyNames(json(sc)))
        if (name !== 'confirmFullAuto' && name !== 'approvalMode' && name !== 'approvalId')
          expect(name, what).not.toMatch(forbidden);
  });

  test('an undo is confirmed only for paths the caller names, one by one', () => {
    const undo = (extra: object): boolean =>
      validate(p('session.undo'), { sessionId: SID, ...extra }).ok;
    expect(undo({ confirmPaths: ['.env'], restoreOutsidePaths: ['/home/u/.bashrc'] })).toBe(true);
    for (const blanket of [
      { confirmAll: true },
      { confirm: true },
      { confirmPaths: true },
      { confirmPaths: '*' },
      { restoreOutside: true },
      { restoreOutsidePaths: 'all' },
      { yes: true },
    ])
      expect(undo(blanket), JSON.stringify(blanket)).toBe(false);
    const props = json(p('session.undo'))['properties'] as Record<string, Obj>;
    expect(Object.keys(props).sort()).toEqual([
      'confirmPaths',
      'force',
      'restoreOutsidePaths',
      'sessionId',
    ]);
    expect(props['confirmPaths']).toMatchObject({ type: 'array', maxItems: 50 });
    expect(props['restoreOutsidePaths']).toMatchObject({ type: 'array', maxItems: 50 });
  });

  test('the text of a message is limited in bytes of UTF-8, not only in characters', () => {
    expect(json(p('session.send'))['properties']).toMatchObject({
      text: { type: 'string', minLength: 1, maxLength: MAX_SEND_TEXT_BYTES },
    });
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('é')).toBe(2);
    expect(utf8ByteLength('日本')).toBe(6);
    expect(utf8ByteLength('😀')).toBe(4);
    expect(utf8ByteLength('\ud800')).toBe(3); // a lone surrogate is written as U+FFFD
    expect(isSendTextWithinLimit('a'.repeat(MAX_SEND_TEXT_BYTES))).toBe(true);
    expect(isSendTextWithinLimit('a'.repeat(MAX_SEND_TEXT_BYTES + 1))).toBe(false);
    // as many characters as the schema allows, but 3 bytes each: the schema accepts it, the byte check does not
    const wide = '日'.repeat(MAX_SEND_TEXT_BYTES / 3 + 1);
    expect(wide.length).toBeLessThan(MAX_SEND_TEXT_BYTES);
    expect(validate(p('session.send'), { sessionId: SID, text: wide }).ok).toBe(true);
    expect(isSendTextWithinLimit(wide)).toBe(false);
    expect(isSendTextWithinLimit('日'.repeat(MAX_SEND_TEXT_BYTES / 3))).toBe(true);
    expect(isSendTextWithinLimit('')).toBe(false);
  });
});

describe('the transcript of session.resume', () => {
  const base = METHOD_SAMPLES['session.resume']?.result as Record<string, unknown>;
  const withItems = (transcript: unknown[]): unknown => ({ ...base, transcript });

  test('a compacted session shows its summary as one item of kind summary', () => {
    const ok = validate(
      METHODS['session.resume'].result,
      withItems([{ kind: 'summary', text: 'We built a login page.' }]),
    );
    expect(ok.ok).toBe(true);
  });

  test('a summary item has text and nothing else is needed; an unknown kind is still refused', () => {
    expect(validate(METHODS['session.resume'].result, withItems([{ kind: 'summary' }])).ok).toBe(
      false,
    );
    expect(
      validate(METHODS['session.resume'].result, withItems([{ kind: 'system', text: 'x' }])).ok,
    ).toBe(false);
  });
});

describe('what the server tells is narrow: no secret has a place in the protocol', () => {
  const LLM_TOKEN_COUNTS = new Set([
    'afterTokens',
    'beforeTokens',
    'completionTokens',
    'keepRecentTokens',
    'minGrowthTokens',
    'promptTokens',
    'sessionTokenBudget',
    'summarizerInputTokens',
    'summaryMaxTokens',
    'windowTokens',
  ]);
  const names = (): { where: string; name: string; node: Obj }[] => {
    const out: { where: string; name: string; node: Obj }[] = [];
    const walk = (where: string, node: Obj): void => {
      for (const [k, v] of Object.entries((node['properties'] ?? {}) as Record<string, Obj>)) {
        out.push({ where, name: k, node: v });
        walk(where, v);
      }
      if (node['items'] !== undefined) walk(where, node['items'] as Obj);
      for (const v of (node['oneOf'] ?? []) as Obj[]) walk(where, v);
    };
    for (const [what, sc] of [...clientOriginated, ...serverOriginated]) walk(what, json(sc));
    return out;
  };

  test('no property is called a token, key, secret, password, credential, authorization, cookie or environment', () => {
    const forbidden =
      /token|secret|passw|credential|api[-_]?key|apikey|private|authoriz|bearer|cookie|environ|^env$|^headers?$|signature|session[-_]?key/i;
    for (const { where, name, node } of names()) {
      if (LLM_TOKEN_COUNTS.has(name)) {
        // a count of model tokens: a number, never text
        expect(['integer', 'number'], `${where} ${name}`).toContain(node['type']);
        continue;
      }
      expect(name, where).not.toMatch(forbidden);
    }
    const seen = new Set(names().map((n) => n.name));
    for (const allowed of LLM_TOKEN_COUNTS) expect(seen.has(allowed), allowed).toBe(true);
  });

  test('config.get and trust.get cannot carry a path, a directory, a file, a URL or a variable', () => {
    for (const method of ['config.get', 'trust.get'] as const) {
      const result = json(METHODS[method].result);
      // by the words of a camelCase name: `grepMaxFilesScanned` is a count of files, `sourceFile` would be a place
      const places = new Set([
        'path',
        'paths',
        'dir',
        'dirs',
        'directory',
        'home',
        'url',
        'uri',
        'env',
        'environment',
        'cwd',
        'root',
        'folder',
        'cmd',
        'command',
        'argv',
        'key',
        'file',
      ]);
      for (const name of propertyNames(result))
        for (const word of name
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .toLowerCase()
          .split(' '))
          expect(places.has(word), `${method} ${name}`).toBe(false);
      // every string in it is short, and the one that names a host is a host
      const walk = (n: Obj, where: string): void => {
        if (n['type'] === 'string' && n['enum'] === undefined && n['const'] === undefined)
          expect(n['maxLength'] as number, where).toBeLessThanOrEqual(2000);
        for (const [k, v] of Object.entries((n['properties'] ?? {}) as Record<string, Obj>))
          walk(v, `${where}/${k}`);
        for (const v of (n['oneOf'] ?? []) as Obj[]) walk(v, where);
      };
      walk(result, method);
    }
    const relay = (json(METHODS['config.get'].result)['properties'] as Record<string, Obj>)[
      'relay'
    ]!;
    const host = (relay['properties'] as Record<string, Obj>)['host']!;
    expect(host['pattern']).toBeDefined();
    const hostPattern = new RegExp(host['pattern'] as string);
    for (const good of ['127.0.0.1:8787', 'localhost', '[::1]:8787', 'relay.example.com'])
      expect(hostPattern.test(good), good).toBe(true);
    for (const bad of [
      'user:secret@host',
      'http://host',
      'host/path',
      'host?x=1',
      'ho st',
      'host#x',
      '',
    ])
      expect(hostPattern.test(bad), bad).toBe(false);
  });

  test('config.get reports the relay as connected-or-not and where the token came from, never the token', () => {
    const relay = (json(METHODS['config.get'].result)['properties'] as Record<string, Obj>)[
      'relay'
    ]!;
    expect(Object.keys(relay['properties'] as object).sort()).toEqual([
      'connected',
      'host',
      'source',
    ]);
    expect(((relay['properties'] as Record<string, Obj>)['source'] as Obj)['enum']).toEqual([
      'env',
      'file',
    ]);
  });
});

describe('the sandbox and MCP state of a session (additive, optional)', () => {
  const start = METHODS['session.start'].result;
  const resume = METHODS['session.resume'].result;
  const old = METHOD_SAMPLES['session.start']!.result as Record<string, unknown>;
  const server = {
    name: 'files',
    state: 'ready',
    tools: 3,
    dropped: 0,
    blocked: 0,
    sandbox: 'active',
    cwd: 'private',
  };

  test('session.start result accepts the new optional fields and an old result without them', () => {
    expect(validate(start, old).ok, 'an old result').toBe(true);
    expect(validate(resume, METHOD_SAMPLES['session.resume']!.result).ok, 'an old resume').toBe(
      true,
    );
    const full = {
      ...old,
      sandbox: {
        state: 'active',
        mode: 'auto',
        kind: 'bubblewrap',
        network: true,
        unixSockets: false,
      },
      mcp: [server, { ...server, name: 'web', state: 'failed', failure: 'startup_timeout' }],
    };
    expect(validate(start, full).ok).toBe(true);
    expect(
      validate(resume, { ...(METHOD_SAMPLES['session.resume']!.result as object), ...full }).ok,
    ).toBe(true);
    // the three states of the sandbox, and an unavailable one with its reason
    for (const sb of [
      { state: 'off' },
      { state: 'unavailable', mode: 'required', reason: 'self_test_failed' },
      { state: 'active', kind: 'seatbelt', network: false },
    ])
      expect(validate(start, { ...old, sandbox: sb }).ok, JSON.stringify(sb)).toBe(true);
    // an empty list is a server with no MCP servers configured
    expect(validate(start, { ...old, mcp: [] }).ok).toBe(true);
  });

  test('the new members are the only way in: a wrong state, a long list, a stray member of a client request', () => {
    for (const bad of [
      { state: 'On' },
      { state: 'active', kind: 'Docker' },
      { state: '' },
      { state: 'active', unixSockets: true },
      { state: 'off', network: 'yes' },
      { state: 'unavailable', reason: 'x'.repeat(65) },
      { state: 'unavailable', reason: 'has space' },
      {},
    ])
      expect(validate(start, { ...old, sandbox: bad }).ok, JSON.stringify(bad)).toBe(false);
    for (const bad of [
      { ...server, state: 'Running' },
      { ...server, sandbox: 'yes please' },
      { ...server, cwd: '/tmp' },
      { ...server, tools: -1 },
      { ...server, name: '' },
      { ...server, name: 'a b' },
      { ...server, failure: 'x'.repeat(65) },
      { name: 'x' },
    ])
      expect(validate(start, { ...old, mcp: [bad] }).ok, JSON.stringify(bad)).toBe(false);
    const nine = Array.from({ length: 9 }, (_, i) => ({ ...server, name: `s${i}` }));
    expect(validate(start, { ...old, mcp: nine }).ok).toBe(false);
    expect(validate(start, { ...old, mcp: nine.slice(0, 8) }).ok).toBe(true);
    // a client cannot set them: the params of the request stay closed
    expect(
      validate(METHODS['session.start'].params, { cwd: '/w', sandbox: { state: 'off' } }).ok,
    ).toBe(false);
    expect(validate(METHODS['session.start'].params, { cwd: '/w', mcp: [] }).ok).toBe(false);
  });

  test('mcp.status carries the servers of one session and a state each; an idle server is a state', () => {
    const n = NOTIFICATIONS['mcp.status'].params;
    const base = { sessionId: SID, seq: 4, servers: [server] };
    expect(validate(n, base).ok).toBe(true);
    for (const state of ['starting', 'ready', 'idle', 'reconnecting', 'failed', 'disabled'])
      expect(validate(n, { ...base, servers: [{ ...server, state }] }).ok, state).toBe(true);
    expect(validate(n, { ...base, servers: [] }).ok).toBe(true);
    // a later state is tolerated (a code word); a word that is not one is not
    expect(validate(n, { ...base, servers: [{ ...server, state: 'gone' }] }).ok).toBe(true);
    expect(validate(n, { ...base, servers: [{ ...server, state: 'Gone!' }] }).ok).toBe(false);
    expect(validate(n, { sessionId: SID, seq: 4 }).ok).toBe(false);
    expect(validate(n, { ...base, seq: 0 }).ok).toBe(false);
    // a notification is open: a member this version does not know is kept, not an error
    expect(validate(n, { ...base, later: 1, servers: [{ ...server, later: 1 }] }).ok).toBe(true);
  });

  test('nothing that launches a server has a place in these shapes: no command, arguments, environment or directory', () => {
    const sch = [json(start), json(NOTIFICATIONS['mcp.status'].params)];
    const members = new Set(sch.flatMap((x) => propertyNames(x)));
    for (const bad of [
      'command',
      'args',
      'argv',
      'env',
      'envPassthrough',
      'path',
      'dir',
      'writable',
      'cmd',
    ])
      expect(members.has(bad), bad).toBe(false);
    // `cwd` of a server is a code word (private | project today), never a path
    const mcp = (json(start)['properties'] as Record<string, Obj>)['mcp'] as Obj;
    const item = mcp['items'] as Obj;
    const cwd = (item['properties'] as Record<string, Obj>)['cwd'] as Obj;
    expect(cwd['enum']).toBeUndefined();
    expect(validate(start, { ...old, mcp: [{ ...server, cwd: '/tmp' }] }).ok).toBe(false);
    expect(validate(start, { ...old, mcp: [{ ...server, cwd: 'tmpfs' }] }).ok).toBe(true);
  });
});

describe('the handshake', () => {
  test('protocol version 1 is the only one, and an unknown major is refused with what is supported', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect([...SUPPORTED_PROTOCOL_VERSIONS]).toEqual([1]);
    expect(negotiateVersion(1)).toEqual({ ok: true, version: 1 });
    for (const v of [0, 2, 3, 100, 2 ** 31 - 1]) {
      const r = negotiateVersion(v);
      expect(r.ok, String(v)).toBe(false);
      expect(r.ok === false && r.code).toBe(RPC_ERRORS.unsupportedVersion);
      expect(r.ok === false && r.data).toEqual({ code: 'unsupported_version', supported: [1] });
    }
  });

  test('a version the client names that this server does not speak is not a params error', () => {
    // -32002 with `supported`, not -32602: so the schema accepts every whole number here
    for (const v of [0, 1, 2, 99])
      expect(
        validate(METHODS.initialize.params, {
          ...(METHOD_SAMPLES['initialize']!.params as object),
          protocolVersion: v,
        }).ok,
      ).toBe(true);
    for (const bad of [1.5, '1', null, -1, 2 ** 31])
      expect(
        validate(METHODS.initialize.params, {
          ...(METHOD_SAMPLES['initialize']!.params as object),
          protocolVersion: bad,
        }).ok,
      ).toBe(false);
  });

  test('the client name and version are short printable text', () => {
    const ok = (name: string, version: string): boolean =>
      validate(METHODS.initialize.params, { protocolVersion: 1, clientInfo: { name, version } }).ok;
    expect(ok('Frapto Desktop', '1.2.3-beta+4')).toBe(true);
    expect(ok('a'.repeat(64), 'v'.repeat(32))).toBe(true);
    expect(ok('a'.repeat(65), '1')).toBe(false);
    expect(ok('a', 'v'.repeat(33))).toBe(false);
    expect(ok('', '1')).toBe(false);
    expect(ok('a\nb', '1')).toBe(false);
    expect(ok('a\x1b[31m', '1')).toBe(false);
    expect(ok('日本', '1')).toBe(false);
  });
});

describe('forward compatibility, run through real peers', () => {
  const clock: PeerClock = { setTimeout: () => 0, clearTimeout: () => undefined };
  const make = (
    role: 'server' | 'client',
    o: Partial<ConstructorParameters<typeof RpcPeer>[0]>,
  ) => {
    const sent: unknown[] = [];
    const peer = new RpcPeer({
      role,
      write: (m) => {
        sent.push(m);
        return 'queued' as never;
      },
      onRequest: () => Promise.resolve({}),
      onNotification: () => undefined,
      limits: { maxInflight: 4, maxPendingOutbound: 4, maxConsecutiveErrors: 50 },
      onFatal: () => undefined,
      clock,
      ...o,
    });
    return { peer, sent };
  };
  const line = (m: unknown) => ({ kind: 'line' as const, text: JSON.stringify(m), bytes: 0 });

  test('the server answers -32602 to a request with a key it does not know and runs one that is exact', async () => {
    const ran: unknown[] = [];
    const { peer, sent } = make('server', {
      methods: serverMethodSpecs(),
      onRequest: (m, p) => {
        ran.push([m, p]);
        return Promise.resolve({ turn: 1 });
      },
    });
    peer.receive(
      line({
        jsonrpc: '2.0',
        id: 1,
        method: 'session.send',
        params: { sessionId: SID, text: 'hi', extra: 1 },
      }),
    );
    expect(sent[0]).toMatchObject({ id: 1, error: { code: RPC_ERRORS.invalidParams } });
    expect(ran).toEqual([]);
    peer.receive(
      line({
        jsonrpc: '2.0',
        id: 2,
        method: 'session.send',
        params: { sessionId: SID, text: 'hi' },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(ran).toEqual([['session.send', { sessionId: SID, text: 'hi' }]]);
    expect(sent[1]).toMatchObject({ id: 2, result: { turn: 1 } });
    peer.receive(line({ jsonrpc: '2.0', id: 3, method: 'session.nope', params: {} }));
    expect(sent[2]).toMatchObject({ id: 3, error: { code: RPC_ERRORS.methodNotFound } });
    peer.close('test');
  });

  test('a server handler that returns a result of the wrong shape never reaches the wire', async () => {
    const { peer, sent } = make('server', {
      methods: serverMethodSpecs(),
      onRequest: () => Promise.resolve({ turn: 'one' }),
    });
    peer.receive(
      line({
        jsonrpc: '2.0',
        id: 1,
        method: 'session.send',
        params: { sessionId: SID, text: 'hi' },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(sent[0]).toMatchObject({
      id: 1,
      error: { code: RPC_ERRORS.internal, data: { code: 'invalid_result' } },
    });
    peer.close('test');
  });

  test('the client ignores a notification it does not know and keeps the keys it does not know of one it does', () => {
    const got: [string, unknown][] = [];
    const { peer } = make('client', {
      notifications: clientNotificationSpecs(),
      onNotification: (m, p) => void got.push([m, p]),
    });
    peer.receive(
      line({ jsonrpc: '2.0', method: 'turn.futureThing', params: { sessionId: SID, seq: 1 } }),
    );
    peer.receive(
      line({ jsonrpc: '2.0', method: 'tool.output.delta', params: { sessionId: SID, seq: 2 } }),
    );
    peer.receive(
      line({
        jsonrpc: '2.0',
        method: 'turn.started',
        params: { ...(NOTIFICATION_SAMPLES['turn.started'] as object), later: true },
      }),
    );
    expect(got).toHaveLength(1);
    expect(got[0]![0]).toBe('turn.started');
    expect((got[0]![1] as Record<string, unknown>)['later']).toBe(true);
    expect(peer.stats.ignoredNotifications).toBe(2);
    peer.close('test');
  });

  test('a notification of a known name with the wrong shape is dropped and counted, not delivered', () => {
    const got: unknown[] = [];
    const { peer } = make('client', {
      notifications: clientNotificationSpecs(),
      onNotification: (_m, p) => void got.push(p),
    });
    peer.receive(
      line({
        jsonrpc: '2.0',
        method: 'turn.started',
        params: { sessionId: 'nope', seq: 0, turn: 1 },
      }),
    );
    expect(got).toEqual([]);
    expect(peer.stats.protocolErrors).toBe(1);
    peer.close('test');
  });

  test('the client answers a server request through the same tables, strictly', () => {
    const got: unknown[] = [];
    const { peer, sent } = make('client', {
      methods: clientMethodSpecs(),
      onRequest: (_m, p) => {
        got.push(p);
        return Promise.resolve({ decision: 'reject' });
      },
    });
    peer.receive(
      line({
        jsonrpc: '2.0',
        id: 's:abc:1',
        method: 'approval.request',
        params: SERVER_REQUEST_SAMPLES['approval.request']!.params,
      }),
    );
    expect(got).toHaveLength(1);
    peer.receive(
      line({
        jsonrpc: '2.0',
        id: 's:abc:2',
        method: 'session.send',
        params: { sessionId: SID, text: 'x' },
      }),
    );
    expect(sent.at(-1)).toMatchObject({
      id: 's:abc:2',
      error: { code: RPC_ERRORS.methodNotFound },
    });
    peer.close('test');
  });
});

describe('types', () => {
  test('MethodParams, MethodResult and NotificationParams resolve (checked by tsc)', () => {
    expectTypeOf<MethodParams<'session.send'>>().toEqualTypeOf<{
      sessionId: string;
      text: string;
    }>();
    expectTypeOf<MethodResult<'session.send'>>().toMatchTypeOf<{ turn: number }>();
    expectTypeOf<MethodParams<'session.start'>['approvalMode']>().toEqualTypeOf<
      'suggest' | 'auto-edit' | 'full-auto' | undefined
    >();
    expectTypeOf<MethodResult<'approval.request'>>().toEqualTypeOf<{
      decision: 'approve' | 'reject' | 'approve_always';
    }>();
    expectTypeOf<NotificationParams<'turn.started'>>().toMatchTypeOf<{
      sessionId: string;
      seq: number;
      turn: number;
    }>();
    expectTypeOf<
      MethodResult<'initialize'>['capabilities']['toolOutputDelta']
    >().toEqualTypeOf<false>();
    // @ts-expect-error an unknown method has no params type
    expectTypeOf<MethodParams<'session.nope'>>().toBeNever();
    expect(true).toBe(true);
  });
});
