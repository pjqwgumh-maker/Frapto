// SPDX-License-Identifier: Apache-2.0
//
// The bridge between the engine's approver and the screen. Whatever goes wrong, the answer is no.
import { describe, expect, it } from 'vitest';
import type { ApprovalDecision } from '@frapto/agent-core';
import { createApproverBridge } from './host-runtime.ts';
import type { ApprovalRequest } from './host.ts';

const req = { id: 'c1', tool: 'run_command' } as unknown as ApprovalRequest;

describe('the approver bridge fails closed', () => {
  it('with nobody attached the answer is reject, not approve', async () => {
    const b = createApproverBridge();
    expect(await b.approver.request(req, new AbortController().signal)).toBe('reject');
  });

  it('after the screen detaches, the answer is reject again', async () => {
    const b = createApproverBridge();
    b.attach(() => Promise.resolve('approve'));
    expect(await b.approver.request(req, new AbortController().signal)).toBe('approve');
    b.attach(undefined);
    expect(await b.approver.request(req, new AbortController().signal)).toBe('reject');
  });

  it('a signal that is already aborted is reject, and the screen is never asked', async () => {
    const b = createApproverBridge();
    let asked = 0;
    b.attach(() => {
      asked++;
      return Promise.resolve('approve');
    });
    const c = new AbortController();
    c.abort();
    expect(await b.approver.request(req, c.signal)).toBe('reject');
    expect(asked).toBe(0);
  });

  it('a handler that throws or rejects is reject', async () => {
    const b = createApproverBridge();
    b.attach(() => Promise.reject(new Error('boom')));
    expect(await b.approver.request(req, new AbortController().signal)).toBe('reject');
    b.attach(() => {
      throw new Error('sync boom');
    });
    await expect(
      Promise.resolve(b.approver.request(req, new AbortController().signal)),
    ).resolves.toBe('reject' satisfies ApprovalDecision);
  });
});
