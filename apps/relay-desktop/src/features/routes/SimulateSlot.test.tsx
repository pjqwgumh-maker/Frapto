// SPDX-License-Identifier: Apache-2.0
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import { EditorStoreProvider } from './editorStore';
import i18n from '../../i18n';
import { outcomeSentence, useRouteSimulation } from './SimulateSlot';
import { groupAttempts } from './simulate/groups';
import { planReplay } from './simulate/plan';
import { ManualScheduler } from './simulate/scheduler.testkit';

function Probe(p: { sched: ManualScheduler }) {
  const sim = useRouteSimulation('fast', p.sched);
  return (
    <button type="button" onClick={() => sim.start('fast')}>
      {sim.state.kind}:{sim.asked ?? '-'}
    </button>
  );
}

describe('useRouteSimulation', () => {
  it('remembers what was asked and runs it through the connection client (and nothing else)', async () => {
    const simulateRoute = vi.fn(() => Promise.resolve({ route: 'fast', attempts: [] }));
    const conn = {
      state: { kind: 'checking' },
      client: { simulateRoute },
    } as unknown as ConnectionApi;
    render(
      <ConnectionContext.Provider value={conn}>
        <EditorStoreProvider>
          <Probe sched={new ManualScheduler()} />
        </EditorStoreProvider>
      </ConnectionContext.Provider>,
    );
    const b = screen.getByRole('button');
    expect(b).toHaveTextContent('idle:-');
    await act(async () => b.click());
    expect(simulateRoute).toHaveBeenCalledWith(
      'fast',
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(b).toHaveTextContent('done:fast');
  });
});

describe('outcomeSentence', () => {
  const t = i18n.t.bind(i18n) as unknown as Parameters<typeof outcomeSentence>[0];
  const say = (...attempts: { target: string; reason?: string }[]) =>
    outcomeSentence(t, groupAttempts(planReplay({ route: 'm', attempts: attempts as never })));
  it('names the first target, and the held back ones, in fixed sentences', async () => {
    await i18n.changeLanguage('en');
    expect(say({ target: 'a/1' }, { target: 'b/2' })).toBe(
      'By the saved order and health, a/1 is tried first.',
    );
    expect(say({ target: 'a/1' }, { target: 'b/2', reason: 'circuit_open' })).toBe(
      'By the saved order and health, a/1 is tried first. 1 target was moved back: b/2.',
    );
    expect(
      say(
        { target: 'a/1' },
        { target: 'b/1', reason: 'circuit_open' },
        { target: 'b/2', reason: 'circuit_open' },
        { target: 'b/3', reason: 'circuit_open' },
        { target: 'b/4', reason: 'circuit_open' },
      ),
    ).toBe(
      'By the saved order and health, a/1 is tried first. 4 targets were moved back: b/1, b/2, b/3….',
    );
    expect(
      say(
        { target: 'a/1' },
        { target: 'b/1', reason: 'circuit_open' },
        { target: 'b/2', reason: 'circuit_open' },
        { target: 'b/3', reason: 'circuit_open' },
      ),
    ).toBe(
      'By the saved order and health, a/1 is tried first. 3 targets were moved back: b/1, b/2, b/3.',
    );
    expect(say({ target: 'a/1', reason: 'circuit_open' })).toBe(
      'No target is in good shape: each is tried last or not at all.',
    );
    expect(say()).toBe(
      'The relay has no target to send this route to, so there is no order to show.',
    );
  });
});
