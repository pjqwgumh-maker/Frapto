// SPDX-License-Identifier: Apache-2.0
//
// State the loop and context compaction share, per `AgentState` and never on it: which states have a turn (or a
// manual compaction) in progress, and which have a session log that failed. Held weakly, so a state that is
// dropped takes its entry with it. A module of its own so that `loop.ts` and `context/runtime.ts` need not import
// each other for it.

import type { AgentState, SessionSink } from './types.js';

/** States with a turn, or a manual compaction, in progress: nothing else may change their history meanwhile. */
export const busyStates = new WeakSet<AgentState>();

/** States whose log failed, and the sink that failed: that sink is not used again for the session. */
export const brokenLogs = new WeakMap<AgentState, SessionSink>();
