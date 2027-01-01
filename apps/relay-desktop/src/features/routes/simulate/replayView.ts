// SPDX-License-Identifier: Apache-2.0
import { groupAttempts, type Attempt } from './groups';
import type { SimulateState } from './useSimulate';

/** What the patchbay draws for a replay: the attempts, and how far the lighting has got. */
export interface ReplayView {
  attempts: Attempt[];
  /** The last step lit so far; `Infinity` once the replay is over. */
  lit: number;
  playing: boolean;
}

/**
 * The board lights only an answer about the route it shows, and only while the order on the board
 * is the order the relay knows (`stale_unsaved` has a plan but the board shows the draft).
 */
export function replayView(
  state: SimulateState,
  asked: string | undefined,
  route: string,
): ReplayView | undefined {
  if (asked !== route) return undefined;
  if (state.kind === 'playing') {
    return { attempts: groupAttempts(state.plan), lit: state.lit, playing: true };
  }
  if (state.kind === 'done') {
    return { attempts: groupAttempts(state.plan), lit: Number.POSITIVE_INFINITY, playing: false };
  }
  return undefined;
}
