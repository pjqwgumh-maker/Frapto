// SPDX-License-Identifier: Apache-2.0
// The approval controller wired to the REAL AppServerClient over the fake app-server, the way the coding screen will
// wire it: what the person does (or does not do) is what the server sees, and the session state agrees.
import { AppServerClient, type ApprovalRequest } from '@frapto/app-server-client';
import { afterEach, describe, expect, it } from 'vitest';
import { liveTurn } from '../reducer';
import { createCodingController, type CodingController } from '../session';
import { ManualClock, flush, until } from '../testkit/rig';
import { createFakeServer, type FakeServer } from '../testkit/fakeServer';
import { CWD, scenarios, type ServerScript } from '../testkit/script';
import { createApprovalController, type ApprovalController } from './controller';

interface Wired {
  fake: FakeServer;
  ctl: CodingController;
  approvals: ApprovalController;
  clock: ManualClock;
}
const live: Wired[] = [];
afterEach(() => {
  for (const w of live.splice(0)) {
    w.approvals.rejectAll('unmounted');
    w.ctl.dispose();
  }
});

async function wire(script: ServerScript): Promise<Wired> {
  const clock = new ManualClock();
  const fake = createFakeServer(script, { clock });
  const box: { ctl?: CodingController } = {};
  const approvals = createApprovalController({
    clock: {
      now: () => clock.now,
      setTimeout: (cb, ms) => clock.setTimeout(cb, ms),
      clearTimeout: (h) => clock.clearTimeout(h),
    },
    asked: (r: ApprovalRequest) => box.ctl?.approvalAsked(r),
    cancelled: (s, id) => box.ctl?.approvalCancelled(s, id),
  });
  const client = await AppServerClient.connect(fake.transport, {
    clientInfo: { name: 'coding-test', version: '1' },
    onApprovalRequest: (req, signal) => approvals.onApprovalRequest(req, signal),
    onProtocolError: (e) => box.ctl?.protocolError(e),
    clock,
  });
  const ctl = createCodingController({ client, workspace: CWD });
  box.ctl = ctl;
  const w = { fake, ctl, approvals, clock };
  live.push(w);
  return w;
}
const tool0 = (w: Wired) => liveTurn(w.ctl.getState())!.tools[0]!;

describe('controller and client together', () => {
  it('nothing is approved until the person decides; then the server runs the tool', async () => {
    const w = await wire(scenarios.approve());
    expect(await w.ctl.open({ kind: 'new' })).toBe('opened');
    const r = await w.ctl.send('write it');
    await until(() => w.approvals.pending().length === 1, 'asked');
    await flush();
    expect(tool0(w).approval).toBe('pending');
    expect(tool0(w).phase).not.toBe('completed');
    const p = w.approvals.pending()[0]!;
    w.approvals.decide(p.approvalId, 'approve', p.sessionId);
    if (r.status === 'started') await r.done;
    expect(tool0(w)).toMatchObject({ approval: 'approved', phase: 'completed' });
    expect(w.approvals.pending()).toEqual([]);
  });

  it('a person saying no: the tool does not run', async () => {
    const w = await wire(scenarios.deny());
    await w.ctl.open({ kind: 'new' });
    const r = await w.ctl.send('write it');
    await until(() => w.approvals.pending().length === 1, 'asked');
    w.approvals.decide(w.approvals.pending()[0]!.approvalId, 'reject');
    if (r.status === 'started') await r.done;
    expect(tool0(w).approval).toBe('rejected');
    expect(tool0(w).approval).not.toBe('approved');
  });

  it('"always" on a request that cannot be remembered is a rejection at the server, not one approve', async () => {
    const w = await wire(scenarios.alwaysNotRemembered());
    await w.ctl.open({ kind: 'new' });
    const r = await w.ctl.send('write it');
    await until(() => w.approvals.pending().length === 1, 'asked');
    w.approvals.decide(w.approvals.pending()[0]!.approvalId, 'approve_always');
    if (r.status === 'started') await r.done;
    expect(tool0(w).approval).toBe('rejected');
    expect(w.fake.approvals.every((a) => a.effective !== 'approve')).toBe(true);
  });

  it('nobody answers: the timeout is a rejection the server sees', async () => {
    const w = await wire(scenarios.approve());
    await w.ctl.open({ kind: 'new' });
    const r = await w.ctl.send('write it');
    await until(() => w.approvals.pending().length === 1, 'asked');
    w.clock.advance(w.approvals.pending()[0]!.req.timeoutMs);
    if (r.status === 'started') await r.done;
    expect(w.approvals.pending()).toEqual([]);
    expect(tool0(w).approval).not.toBe('approved');
    expect(w.fake.approvals.every((a) => a.effective !== 'approve')).toBe(true);
  });

  it('the person stops the turn while it waits: rejected, and a click afterwards does nothing', async () => {
    const w = await wire(scenarios.interruptInApproval());
    await w.ctl.open({ kind: 'new' });
    const r = await w.ctl.send('go');
    await until(() => w.approvals.pending().length === 1, 'asked');
    await until(() => liveTurn(w.ctl.getState())?.tools[0]?.approval === 'pending', 'shown');
    const id = w.approvals.pending()[0]!.approvalId;
    expect(await w.ctl.interrupt()).toBe(true);
    if (r.status === 'started') await r.done;
    await flush();
    expect(w.approvals.pending()).toEqual([]);
    w.approvals.decide(id, 'approve');
    await flush();
    expect(tool0(w).approval).toBe('cancelled');
    expect(w.fake.approvals.every((a) => a.effective !== 'approve')).toBe(true);
  });

  it('the connection dies while it waits: the request ends as a rejection', async () => {
    const w = await wire(scenarios.approve());
    await w.ctl.open({ kind: 'new' });
    const r = await w.ctl.send('go');
    await until(() => w.approvals.pending().length === 1, 'asked');
    await until(() => liveTurn(w.ctl.getState())?.tools[0]?.approval === 'pending', 'shown');
    w.fake.crash({ code: 9 });
    if (r.status === 'started') await r.done;
    await flush(500);
    expect(w.approvals.pending()).toEqual([]);
    expect(tool0(w).approval).toBe('cancelled');
    expect(w.fake.approvals.every((a) => a.effective !== 'approve')).toBe(true);
  });
});
