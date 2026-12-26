// SPDX-License-Identifier: Apache-2.0
// The generated protocol document: one JSON Schema bundle of every message, byte-for-byte reproducible, written with
// the documented vocabulary only, and compared with the committed copy by a check that fails on any difference.
import { describe, expect, test } from 'vitest';
import { evalSchema, type Obj } from './jsonschema.evaluator.testkit';
import { RPC_ERRORS } from './errors';
import * as limits from './limits';
import { METHODS, SERVER_REQUESTS } from './methods';
import { NOTIFICATIONS } from './notifications';
import {
  PROTOCOL_SCHEMA_ID,
  compareSnapshot,
  protocolDocument,
  renderProtocolSchema,
} from './protocol';
import { JSON_SCHEMA_KEYWORDS, jsonSchemaKeywords, type JsonSchema } from './schema';
import {
  METHOD_SAMPLES,
  NOTIFICATION_SAMPLES,
  SERVER_REQUEST_SAMPLES,
} from './protocol.samples.testkit';

const text = renderProtocolSchema();
const doc = JSON.parse(text) as Obj;
const at = (...path: string[]): Obj =>
  path.reduce<Obj>((n, k) => (n['properties'] as Record<string, Obj>)[k]!, doc);

describe('the document', () => {
  test('it holds every method, server request and notification, with the schema of each message', () => {
    expect(doc['$id']).toBe(PROTOCOL_SCHEMA_ID);
    expect(Object.keys(at('methods')['properties'] as object).sort()).toEqual(
      Object.keys(METHODS).sort(),
    );
    expect(Object.keys(at('serverRequests')['properties'] as object)).toEqual(
      Object.keys(SERVER_REQUESTS),
    );
    expect(Object.keys(at('notifications')['properties'] as object).sort()).toEqual(
      Object.keys(NOTIFICATIONS).sort(),
    );
    // the schema inside is the one that judges a sample
    const send = at('methods', 'session.send');
    const params = (send['properties'] as Record<string, Obj>)['params']!;
    expect(evalSchema(params, METHOD_SAMPLES['session.send']!.params)).toBe(true);
    expect(evalSchema(params, { sessionId: 'x', text: 'y' })).toBe(false);
    const note = (at('notifications', 'turn.completed')['properties'] as Record<string, Obj>)[
      'params'
    ]!;
    expect(evalSchema(note, NOTIFICATION_SAMPLES['turn.completed'])).toBe(true);
    const approval = at('serverRequests', 'approval.request')['properties'] as Record<string, Obj>;
    expect(
      evalSchema(approval['params']!, SERVER_REQUEST_SAMPLES['approval.request']!.params),
    ).toBe(true);
    expect(evalSchema(approval['result']!, { decision: 'approve' })).toBe(true);
  });

  test('it carries the protocol version, the error codes and the limits, so a change to any of them is a diff', () => {
    expect(at('protocolVersion')).toEqual({ type: 'number', const: 1 });
    for (const [name, code] of Object.entries(RPC_ERRORS))
      expect(at('errors', name), name).toEqual({ type: 'number', const: code });
    for (const [name, value] of Object.entries(limits))
      expect(at('limits', name), name).toEqual({ type: 'number', const: value });
    expect(at('reserved', 'tool.output.delta')).toEqual({ type: 'string', const: 'future' });
  });

  test('it uses only the documented vocabulary', () => {
    expect(
      jsonSchemaKeywords(doc as JsonSchema).every((k) => JSON_SCHEMA_KEYWORDS.includes(k)),
    ).toBe(true);
    expect(protocolDocument()).toEqual(doc);
  });
});

describe('the text is the same on every run and every platform', () => {
  test('two renders are the same bytes', () => {
    expect(renderProtocolSchema()).toBe(text);
    expect(renderProtocolSchema()).toBe(renderProtocolSchema());
  });

  test('LF only, one final newline, two-space indent, ASCII only', () => {
    expect(text).not.toMatch(/\r/);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
    expect(text).toMatch(/^\{\n {2}"/);
    expect(text).toMatch(/^[\x0a\x20-\x7e]*$/); // nothing a locale, an editor or a terminal could change
  });

  test('keys are sorted at every level', () => {
    const check = (v: unknown, where: string): void => {
      if (Array.isArray(v)) v.forEach((x, i) => check(x, `${where}/${i}`));
      else if (typeof v === 'object' && v !== null) {
        const keys = Object.keys(v);
        const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        expect(keys, where).toEqual(sorted);
        for (const k of keys) check((v as Record<string, unknown>)[k], `${where}/${k}`);
      }
    };
    check(doc, '');
  });

  test('the text does not depend on the order things are listed in the source', () => {
    // property order of the source is not the order of the output: shuffle the document and render it again
    const shuffle = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(shuffle)
        : typeof v === 'object' && v !== null
          ? Object.fromEntries(
              Object.entries(v)
                .reverse()
                .map(([k, x]) => [k, shuffle(x)]),
            )
          : v;
    expect(renderProtocolSchema(shuffle(doc) as Obj)).toBe(text);
  });
});

describe('the snapshot check', () => {
  test('it passes for the same text', () => {
    expect(compareSnapshot(text, text)).toEqual({ ok: true });
  });

  test('it fails when the schema changes, and says how to fix it', () => {
    // one limit, one enum value, one key: each is a different text, and each is refused
    const tweaks: [string, (d: Obj) => void][] = [
      [
        'a limit',
        (d) =>
          ((
            (d['properties'] as Record<string, Obj>)['limits']!['properties'] as Record<string, Obj>
          )['MAX_SESSIONS']!['const'] = 9),
      ],
      [
        'a new required key',
        (d) => {
          const p = (
            (d['properties'] as Record<string, Obj>)['methods']!['properties'] as Record<
              string,
              Obj
            >
          )['session.close']!;
          (p['required'] as string[]).push('extra');
        },
      ],
      ['the id', (d) => void (d['$id'] = 'urn:other')],
    ];
    for (const [what, tweak] of tweaks) {
      const changed = JSON.parse(text) as Obj;
      tweak(changed);
      const result = compareSnapshot(renderProtocolSchema(changed), text);
      expect(result.ok, what).toBe(false);
      expect(!result.ok && result.reason, what).toBe('drift');
      expect(!result.ok && result.hint, what).toMatch(/pnpm gen:appserver/);
    }
  });

  test('it fails when the committed file is missing or empty or cut short', () => {
    for (const bad of [
      undefined,
      '',
      text.slice(0, -1),
      text.slice(0, text.length / 2),
      text + '\n',
      text.replace(/\n/g, '\r\n'),
    ]) {
      const r = compareSnapshot(bad, text);
      expect(r.ok, String(bad?.length)).toBe(false);
      expect(!r.ok && r.reason).toBe(bad === undefined ? 'missing' : 'drift');
    }
  });
});
