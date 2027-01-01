// SPDX-License-Identifier: Apache-2.0
import { useMemo } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import { prefersReducedMotion } from '../dashboard/lampBoot';
import { createTimeoutScheduler } from './simulate/scheduler';
import { useSimulate } from './simulate/useSimulate';

/**
 * The simulate hook wired to the connection: the real scheduler, the user's motion preference, and
 * the relay client (which this layer can only ask to simulate, see `SimulateClient`). Task 11 draws
 * the button and the lit cords from what it returns.
 */
export function useRouteSimulation(name: string) {
  const { client } = useConnection();
  const scheduler = useMemo(() => createTimeoutScheduler(), []);
  return useSimulate(name, { client, scheduler, reduced: prefersReducedMotion() });
}

/**
 * Where the "Simulate" button and the lit-cord replay go. It draws nothing yet (the button must not
 * appear before the replay is drawn); for now it only holds the state, so the layer runs in the
 * real screen and is visible to tests and to the next task as `data-sim-state`.
 */
export function SimulateSlot({ name }: { name: string }) {
  const { state } = useRouteSimulation(name);
  return <div className="pb-simulate-slot" data-slot="simulate" data-sim-state={state.kind} />;
}
