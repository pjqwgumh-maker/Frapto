// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { replayView } from './replayView';
import { planReplay } from './plan';
import type { SimulateState } from './useSimulate';

const plan = planReplay({
  route: 'fast',
  attempts: [
    { target: 'a/x', key_name: 'k', reason: 'circuit_open' },
    { target: 'b/y', key_name: 'k2' },
  ],
});

describe('replayView: what the board lights', () => {
  it('playing: the attempts and the step lit so far', () => {
    const v = replayView({ kind: 'playing', lit: 0, plan }, 'fast', 'fast');
    expect(v?.lit).toBe(0);
    expect(v?.playing).toBe(true);
    expect(v?.attempts.map((a) => a.target)).toEqual(['a/x', 'b/y']);
  });

  it('done: everything is lit and nothing is playing', () => {
    const v = replayView({ kind: 'done', plan }, 'fast', 'fast');
    expect(v?.lit).toBe(Number.POSITIVE_INFINITY);
    expect(v?.playing).toBe(false);
  });

  it.each<[string, SimulateState]>([
    ['idle', { kind: 'idle' }],
    ['loading', { kind: 'loading' }],
    ['error', { kind: 'error', type: 'unreachable' }],
    [
      'stale_unsaved (the board shows the draft, not what was simulated)',
      { kind: 'stale_unsaved', plan },
    ],
  ])('%s: the board is not lit', (_n, state) => {
    expect(replayView(state, 'fast', 'fast')).toBeUndefined();
  });

  it("an answer about another route or model does not light this route's cords", () => {
    expect(replayView({ kind: 'done', plan }, 'main', 'fast')).toBeUndefined();
    expect(replayView({ kind: 'done', plan }, undefined, 'fast')).toBeUndefined();
  });
});
