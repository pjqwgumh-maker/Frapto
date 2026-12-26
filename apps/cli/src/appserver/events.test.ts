// SPDX-License-Identifier: Apache-2.0
//
// The mapping from the agent loop's events to protocol notifications: total, validated against the protocol's own
// schema, and it adds nothing the schema does not list.
import {
  DETAIL_CODES,
  LOOP_ERROR_CODES,
  createRedactor,
  type AgentEvent,
  type CompactionFailCode,
  type CompactionReason,
  type StopReason,
} from '@frapto/agent-core';
import {
  MAX_ACTION_PATHS,
  MAX_MESSAGE_TEXT_CHARS,
  NOTIFICATIONS,
  toJsonSchema,
  validate,
} from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import { agentEventToNotification, type EventContext } from './events.ts';
import { sid } from './testkit.ts';

const ctx = (over: Partial<EventContext> = {}): EventContext => ({
  sessionId: sid(1),
  turn: 3,
  ...over,
});
const usage = { promptTokens: 10, completionTokens: 5 };
const summary = { summary: 'write a.txt', paths: ['a.txt'] };

const REASONS: CompactionReason[] = ['auto', 'manual', 'overflow'];
const FAIL_CODES: CompactionFailCode[] = [
  'nothing_to_compact',
  'summarizer_failed',
  'summarizer_timeout',
  'summary_invalid',
  'summary_ineffective',
  'aborted',
  'disabled',
  'budget',
  'log_failed',
  'context_full',
];
const STOPS: StopReason[] = ['complete', 'max_tool_calls', 'budget', 'aborted', 'error'];

/** One event of every shape the loop can produce, with every enumerated value. */
function allEvents(): AgentEvent[] {
  const out: AgentEvent[] = [
    { type: 'turn_started', turn: 3 },
    {
      type: 'relay_meta',
      meta: { requestId: 'r1', route: 'a', target: 'b', attempts: 2, fallbackReason: 'x' },
    },
    { type: 'relay_meta', meta: {} },
    { type: 'message_delta', text: 'hi' },
    { type: 'assistant_message', text: 'hello' },
    { type: 'assistant_message', text: 'he', partial: true },
    { type: 'tool_proposed', id: 'c1', tool: 'write_file', summary },
    {
      type: 'approval_requested',
      id: 'c1',
      tool: 'write_file',
      summary,
      reason: 'because',
      canRemember: true,
      hazards: 0,
      nonAscii: 0,
    },
    { type: 'approval_resolved', id: 'c1', decision: 'approve' },
    { type: 'approval_resolved', id: 'c1', decision: 'reject' },
    { type: 'approval_resolved', id: 'c1', decision: 'approve_always' },
    { type: 'approval_resolved', id: 'c1', decision: 'denied' },
    { type: 'tool_completed', id: 'c1', tool: 'write_file', isError: false, preview: 'ok' },
    { type: 'retrying', reason: 'stream dropped' },
  ];
  for (const reason of REASONS) {
    out.push({ type: 'compaction_started', reason, beforeTokens: 100 });
    for (const method of ['summary', 'elision'] as const) {
      out.push({
        type: 'compaction_completed',
        reason,
        method,
        beforeTokens: 100,
        afterTokens: 40,
        replacedMessages: 6,
        generation: 1,
        usage,
      });
    }
    for (const code of FAIL_CODES) {
      for (const fallback of ['continued', 'elided', 'stopped'] as const) {
        out.push({ type: 'compaction_failed', reason, code, message: 'fixed', fallback });
      }
    }
    out.push({
      type: 'compaction_failed',
      reason,
      code: 'summary_invalid',
      message: 'm',
      fallback: 'continued',
      usage,
    });
  }
  for (const code of LOOP_ERROR_CODES) {
    out.push({ type: 'error', code, message: 'broke' });
    out.push({ type: 'error', code, message: 'broke', outcomeUnknown: true, httpStatus: 503 });
  }
  for (const stopReason of STOPS) {
    out.push({ type: 'turn_completed', turn: 3, stopReason, usage, toolCalls: 2, deniedCount: 1 });
    for (const detailCode of DETAIL_CODES) {
      out.push({
        type: 'turn_completed',
        turn: 3,
        stopReason,
        usage: { ...usage, estimated: true },
        toolCalls: 0,
        deniedCount: 0,
        detail: 'English sentence',
        detailCode,
        compactions: 1,
        consumerErrors: 2,
      });
    }
  }
  return out;
}

describe('every AgentEvent maps to a notification that validates against its schema', () => {
  const events = allEvents();
  it.each(events.map((e, i) => [i, e.type, e] as const))('#%i %s', (_i, _t, e) => {
    const n = agentEventToNotification(e, ctx({ approvalIdFor: () => 'ap_1' }));
    if (e.type === 'approval_requested') {
      expect(n).toBeNull(); // asked of the client as a request by the approval bridge, not told as a notification
      return;
    }
    expect(n).not.toBeNull();
    const def = (NOTIFICATIONS as unknown as Record<string, { params: never }>)[n!.method];
    expect(def, n!.method).toBeDefined();
    const checked = validate(def!.params, { ...n!.params, seq: 1 });
    expect(checked.ok ? [] : checked.issues).toEqual([]);
  });

  it('covers every event type of the loop', () => {
    const seen = new Set(events.map((e) => e.type));
    expect([...seen].sort()).toEqual(
      [
        'approval_requested',
        'approval_resolved',
        'assistant_message',
        'compaction_completed',
        'compaction_failed',
        'compaction_started',
        'error',
        'message_delta',
        'relay_meta',
        'retrying',
        'tool_completed',
        'tool_proposed',
        'turn_completed',
        'turn_started',
      ].sort(),
    );
  });

  it('events carry no field the schema does not list (the server adds nothing)', () => {
    for (const e of events) {
      const n = agentEventToNotification(e, ctx({ approvalIdFor: () => 'ap_1' }));
      if (n === null) continue;
      const def = (NOTIFICATIONS as unknown as Record<string, { params: never }>)[n.method]!;
      const props = Object.keys(
        (toJsonSchema(def.params) as { properties: Record<string, unknown> }).properties,
      );
      expect(
        Object.keys(n.params).filter((k) => !props.includes(k)),
        e.type,
      ).toEqual([]);
      // nothing of the session's own bookkeeping goes out through the mapping
      expect(JSON.stringify(n.params)).not.toContain('fingerprint');
      expect(JSON.stringify(n.params)).not.toContain('consumerErrors');
      expect(JSON.stringify(n.params)).not.toContain('English sentence');
    }
  });

  it('the mapping is total at compile time', () => {
    // typecheck-only: an event type the mapping does not know is a compile error, so adding a type to AgentEvent
    // without a case here breaks the build. (At run time it is still refused, below.)
    // @ts-expect-error not an AgentEvent
    expect(() => agentEventToNotification({ type: 'something_new' }, ctx())).toThrow(TypeError);
  });
});

describe('what a field says', () => {
  it('names the session and the turn, and the tool call by its id', () => {
    const n = agentEventToNotification(
      { type: 'tool_completed', id: 'c9', tool: 't', isError: true, preview: 'p' },
      ctx(),
    );
    expect(n).toEqual({
      method: 'tool.completed',
      params: {
        sessionId: sid(1),
        turn: 3,
        toolCallId: 'c9',
        tool: 't',
        isError: true,
        preview: 'p',
      },
    });
  });

  it('action summaries are passed through without a second escaping', () => {
    const escaped = 'rm \\x1b[2J \\u202e evil \\\\ "quoted" <b>';
    const n = agentEventToNotification(
      {
        type: 'tool_proposed',
        id: 'c1',
        tool: 'run_command',
        summary: {
          summary: escaped,
          paths: [escaped],
          command: escaped,
          diff: `- ${escaped}\n+ ${escaped}`,
          fingerprint: 'abc',
          previewIncomplete: true,
        },
      },
      ctx(),
    );
    expect(n!.params['summary']).toEqual({
      summary: escaped,
      paths: [escaped],
      command: escaped,
      diff: `- ${escaped}\n+ ${escaped}`,
      previewIncomplete: true,
    });
  });

  it('approval_resolved names the approval the bridge made, or none for a policy denial', () => {
    const asked = agentEventToNotification(
      { type: 'approval_resolved', id: 'c1', decision: 'approve' },
      ctx({ approvalIdFor: (id) => (id === 'c1' ? 'ap_x' : undefined) }),
    );
    expect(asked!.params).toMatchObject({
      toolCallId: 'c1',
      approvalId: 'ap_x',
      decision: 'approve',
    });
    const denied = agentEventToNotification(
      { type: 'approval_resolved', id: 'c2', decision: 'denied' },
      ctx({ approvalIdFor: () => undefined }),
    );
    expect(denied!.params).not.toHaveProperty('approvalId');
  });

  it('turn_completed keeps the codes and drops the English sentence', () => {
    const n = agentEventToNotification(
      {
        type: 'turn_completed',
        turn: 3,
        stopReason: 'budget',
        usage,
        toolCalls: 4,
        deniedCount: 1,
        detail: 'The turn hit its wall-clock limit.',
        detailCode: 'wall_clock',
        compactions: 2,
      },
      ctx(),
    );
    expect(n!.params).toMatchObject({
      stopReason: 'budget',
      detailCode: 'wall_clock',
      toolCalls: 4,
      deniedCount: 1,
      compactions: 2,
      usage: { promptTokens: 10, completionTokens: 5 },
    });
    expect(n!.params).not.toHaveProperty('detail');
  });

  it('a tool call id the protocol cannot carry is changed the same way everywhere', () => {
    const odd = 'call|with space/and:more';
    const proposed = agentEventToNotification(
      { type: 'tool_proposed', id: odd, tool: 't', summary },
      ctx(),
    );
    const done = agentEventToNotification(
      { type: 'tool_completed', id: odd, tool: 't', isError: false, preview: '' },
      ctx(),
    );
    const id = proposed!.params['toolCallId'];
    expect(id).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/);
    expect(done!.params['toolCallId']).toBe(id);
  });

  it('numbers that are not whole counts become 0, so a notification is always valid', () => {
    const n = agentEventToNotification(
      {
        type: 'turn_completed',
        turn: 3,
        stopReason: 'complete',
        usage: { promptTokens: -1, completionTokens: Number.NaN },
        toolCalls: 1.5,
        deniedCount: Infinity,
      },
      ctx(),
    );
    expect(n!.params).toMatchObject({
      usage: { promptTokens: 0, completionTokens: 0 },
      toolCalls: 0,
      deniedCount: 0,
    });
  });
});

describe('the turn number is always one the protocol accepts', () => {
  it('a compaction before the first turn (state.turn is 0) is told as turn 1, not 0', () => {
    for (const bad of [0, -3, 1.5, Number.NaN, 2 ** 40]) {
      const n = agentEventToNotification(
        { type: 'compaction_started', reason: 'manual', beforeTokens: 10 },
        ctx({ turn: bad }),
      );
      const checked = validate(
        (NOTIFICATIONS as unknown as Record<string, { params: never }>)['compaction.started']!
          .params,
        { ...n!.params, seq: 1 },
      );
      expect(checked.ok, String(bad)).toBe(true);
    }
  });
});

describe('errors are told with a fixed sentence per code', () => {
  it.each([...LOOP_ERROR_CODES])(
    '%s never carries the text the loop (or the peer behind it) wrote',
    (code) => {
      const n = agentEventToNotification(
        {
          type: 'error',
          code,
          message: 'PEERTEXT /etc/passwd upstream said no',
          outcomeUnknown: true,
          httpStatus: 502,
        },
        ctx(),
      );
      const p = n!.params as { message: string; code: string };
      expect(p.code).toBe(code);
      expect(p.message).not.toContain('PEERTEXT');
      expect(p.message).not.toContain('/etc/passwd');
      expect(p.message.length).toBeGreaterThan(5);
      expect(p.message.length).toBeLessThan(200);
    },
  );
});

describe('texts are redacted again and bounded', () => {
  const SECRET = 'registered-secret-value-12345';
  const redact = createRedactor([SECRET]);

  it('a secret in any free text never leaves, whatever produced the event', () => {
    const s = `token ${SECRET}`;
    const events: AgentEvent[] = [
      { type: 'message_delta', text: s },
      { type: 'assistant_message', text: s },
      {
        type: 'tool_proposed',
        id: 'c',
        tool: 't',
        summary: { summary: s, paths: [s], command: s, diff: s },
      },
      { type: 'tool_completed', id: 'c', tool: 't', isError: false, preview: s },
      { type: 'retrying', reason: s },
      {
        type: 'compaction_failed',
        reason: 'auto',
        code: 'summarizer_failed',
        message: s,
        fallback: 'continued',
      },
      { type: 'error', code: 'internal', message: s },
    ];
    for (const e of events) {
      const n = agentEventToNotification(e, ctx({ redact }));
      expect(JSON.stringify(n), e.type).not.toContain(SECRET);
    }
  });

  it('relay headers are display-safe: control characters are removed and the length is bounded', () => {
    const n = agentEventToNotification(
      {
        type: 'relay_meta',
        meta: {
          requestId: `r\u001b[31m${'x'.repeat(500)}`,
          route: `a\u202eb`,
          fallbackReason: SECRET,
        },
      },
      ctx({ redact, sanitise: (t) => redact(t.replace(/[\u0000-\u001f\u202e]/g, '')) }),
    );
    const p = n!.params as Record<string, string>;
    expect(p['requestId']!.length).toBeLessThanOrEqual(200);
    expect(p['requestId']).not.toContain('\u001b');
    expect(p['route']).not.toContain('\u202e');
    expect(JSON.stringify(p)).not.toContain(SECRET);
  });

  it('a very long answer is cut and marked truncated; a long list of paths says the preview is incomplete', () => {
    const long = agentEventToNotification(
      { type: 'assistant_message', text: 'a'.repeat(MAX_MESSAGE_TEXT_CHARS + 10) },
      ctx(),
    );
    expect((long!.params['text'] as string).length).toBe(MAX_MESSAGE_TEXT_CHARS);
    expect(long!.params['truncated']).toBe(true);
    const paths = Array.from({ length: MAX_ACTION_PATHS + 5 }, (_, i) => `p${i}`);
    const many = agentEventToNotification(
      { type: 'tool_proposed', id: 'c', tool: 't', summary: { summary: 's', paths } },
      ctx(),
    );
    const sum = many!.params['summary'] as { paths: string[]; previewIncomplete?: boolean };
    expect(sum.paths).toHaveLength(MAX_ACTION_PATHS);
    expect(sum.previewIncomplete).toBe(true);
  });
});
