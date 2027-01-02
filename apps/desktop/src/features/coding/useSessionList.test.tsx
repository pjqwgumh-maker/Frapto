// SPDX-License-Identifier: Apache-2.0
// The rules under the list of past conversations, against the REAL client over the fake app-server: a list that
// fails says so in a fixed way, a resume is one request however often the key is pressed, a resume that nobody
// answers is "unknown" and is not sent again, and what comes back late for a folder left behind is not shown.
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { CodingController } from '../../coding/session';
import { INITIAL_STATE, type CodingState } from '../../coding/reducer';
import { closeRigs, connectRig, flush, type Rig } from '../../coding/testkit/rig';
import { SID, SID_2, SILENCE, fail } from '../../coding/testkit/script';
import { useSessionList } from './useSessionList';

afterEach(() => closeRigs());

const LIST = {
  sessions: [
    { id: SID_2, createdAt: '2026-12-30T10:00:00Z', preview: '\u001b[1mfix\u001b[0m the typo' },
    { id: SID, createdAt: '2026-12-29T09:00:00Z', preview: 'add a login page' },
  ],
};

/** The hook over a rig's controller, with the state re-read after each change the controller makes. */
function mount(rig: Rig) {
  return renderHook(() => {
    const [state, setState] = useControllerState(rig.ctl);
    void setState;
    return useSessionList({ controller: rig.ctl, state });
  });
}
import { useEffect, useState } from 'react';
function useControllerState(c: CodingController): [CodingState, unknown] {
  const [s, set] = useState<CodingState>(c?.getState() ?? INITIAL_STATE);
  useEffect(() => c.subscribe(() => set(c.getState())), [c]);
  return [s, set];
}
const resumes = (rig: Rig) => rig.fake.calls.filter((c) => c.method === 'session.resume');
const listCalls = (rig: Rig) => rig.fake.calls.filter((c) => c.method === 'session.list');

describe('useSessionList: the list', () => {
  it('is loading, then ready with the sessions as the reducer cleaned them', async () => {
    const rig = await connectRig({ 'session.list': LIST });
    const { result } = mount(rig);
    expect(result.current.list).toBe('loading');
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    expect(result.current.sessions.map((s) => s.id)).toEqual([SID_2, SID]);
    expect(result.current.sessions[0]!.preview).toContain('fix the typo');
    expect(result.current.sessions[0]!.preview).not.toContain('\u001b');
  });

  it('a failed read is `failed` (a fixed state: no server word reaches it) and is not retried by itself', async () => {
    const rig = await connectRig({ 'session.list': fail(-32603) });
    const { result } = mount(rig);
    await waitFor(() => expect(result.current.list === 'failed').toBe(true));
    await flush();
    expect(listCalls(rig)).toHaveLength(1);
    expect(result.current.sessions).toEqual([]);
  });

  it("reading again is the person's key: one more request, and the list comes", async () => {
    let n = 0;
    const rig = await connectRig({
      'session.list': () => {
        if (++n === 1) return fail(-32603);
        return LIST;
      },
    });
    const { result } = mount(rig);
    await waitFor(() => expect(result.current.list === 'failed').toBe(true));
    await act(async () => {
      await result.current.reload();
    });
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    expect(listCalls(rig)).toHaveLength(2);
  });

  it('an answer for a folder that was left is not shown', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const rig = await connectRig({
      'session.list': async () => {
        await held;
        return LIST;
      },
    });
    const { result } = mount(rig);
    await flush();
    act(() => rig.ctl.setWorkspace('/somewhere/else'));
    release();
    await flush();
    expect(result.current.sessions).toEqual([]);
  });
});

describe('useSessionList: resume', () => {
  it('two presses that arrive together are one request (the second is `busy`)', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const rig = await connectRig({
      'session.list': LIST,
      'session.resume': async (p) => {
        await held;
        return resumeResult(p as { sessionId: string });
      },
    });
    const { result } = mount(rig);
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    let a!: Promise<unknown>;
    let b!: Promise<unknown>;
    act(() => {
      a = result.current.resume(SID_2);
      b = result.current.resume(SID);
    });
    expect(result.current.resumingId).toBe(SID_2);
    release();
    await act(async () => {
      expect(await b).toBe('busy');
      expect(await a).toBe('opened');
    });
    expect(resumes(rig)).toHaveLength(1);
    expect(result.current.resumingId).toBeNull();
    expect(result.current.note).toBeUndefined();
  });

  it('starting a new conversation while one is being resumed is `busy` too: one request at a time', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const rig = await connectRig({
      'session.list': LIST,
      'session.resume': async (p) => {
        await held;
        return resumeResult(p as { sessionId: string });
      },
    });
    const { result } = mount(rig);
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    let a!: Promise<unknown>;
    let b!: Promise<unknown>;
    act(() => {
      a = result.current.resume(SID_2);
      b = result.current.startNew();
    });
    release();
    await act(async () => {
      expect(await b).toBe('busy');
      await a;
    });
    expect(rig.fake.calls.filter((c) => c.method === 'session.start')).toHaveLength(0);
  });

  it('an id that is not in the list is never sent', async () => {
    const rig = await connectRig({ 'session.list': LIST });
    const { result } = mount(rig);
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    await act(async () => {
      expect(await result.current.resume('s_zzzzzzzzzzzzzzzz')).toBe('not_listed');
      expect(await result.current.resume('../../etc/passwd')).toBe('not_listed');
    });
    expect(resumes(rig)).toHaveLength(0);
  });

  it('a server that is full is told as full; one that refuses as failed; nothing is opened in either', async () => {
    const rig = await connectRig({ 'session.list': LIST, maxSessions: 1 });
    const { result } = mount(rig);
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    await rig.client.startSession({ cwd: rig.ctl.getState().workspace! });
    await act(async () => {
      expect(await result.current.resume(SID_2)).toBe('full');
    });
    expect(result.current.note).toEqual({ id: SID_2, result: 'full' });
    expect(rig.ctl.getState().current).toBeUndefined();
    const no = await connectRig({
      'session.list': LIST,
      'session.resume': fail(-32003, 'unknown_session'),
    });
    const b = mount(no);
    await waitFor(() => expect(b.result.current.list === 'ready').toBe(true));
    await act(async () => {
      expect(await b.result.current.resume(SID_2)).toBe('failed');
    });
    expect(b.result.current.note).toEqual({ id: SID_2, result: 'failed' });
  });

  it('a resume nobody answers is `unknown`, is not sent again, and the key works again for the person', async () => {
    const rig = await connectRig({ 'session.list': LIST, 'session.resume': SILENCE });
    const { result } = mount(rig);
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    let p!: Promise<unknown>;
    act(() => {
      p = result.current.resume(SID_2);
    });
    await flush();
    await act(async () => {
      rig.clock.advance(30_000);
      expect(await p).toBe('unknown');
    });
    expect(result.current.note).toEqual({ id: SID_2, result: 'unknown' });
    expect(result.current.resumingId).toBeNull();
    rig.clock.advance(600_000);
    await flush();
    expect(resumes(rig)).toHaveLength(1);
  });

  it('a note belongs to one press: the next press clears it, and so does a change of folder', async () => {
    const rig = await connectRig({
      'session.list': LIST,
      'session.resume': fail(-32003, 'unknown_session'),
    });
    const { result } = mount(rig);
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    await act(async () => {
      await result.current.resume(SID_2);
    });
    expect(result.current.note).toBeDefined();
    act(() => rig.ctl.setWorkspace('/else'));
    expect(result.current.note).toBeUndefined();
  });

  it('a resume is asked in the mode the screen holds, and the opened one is `currentId`', async () => {
    const rig = await connectRig({ 'session.list': LIST });
    const { result } = renderHook(() => {
      const [state] = useControllerState(rig.ctl);
      return useSessionList({ controller: rig.ctl, state, mode: 'auto-edit' });
    });
    await waitFor(() => expect(result.current.list === 'ready').toBe(true));
    await act(async () => {
      expect(await result.current.resume(SID_2)).toBe('opened');
    });
    expect(resumes(rig)[0]!.params).toMatchObject({ approvalMode: 'auto-edit' });
    expect(result.current.currentId).toBeDefined();
  });
});

function resumeResult(p: { sessionId: string }) {
  return {
    sessionId: p.sessionId,
    cwd: '/home/user/project',
    approvalMode: 'suggest' as const,
    route: 'frapto/auto',
    warnings: [],
    trust: { permissions: 'none' as const, instructions: 'none' as const },
    transcript: [],
  } as never;
}
