// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAnnounce } from '../../app/live/announcer';
import { useConnection } from '../../app/connection/useConnectionState';
import { AuthFailed } from './AuthFailed';
import { GateFrame } from './GateFrame';
import { NoRoutes } from './NoRoutes';
import { RelayMissing } from './RelayMissing';
import { StoreUnavailable } from './StoreUnavailable';

/** What the chat screen knows that the connection does not: there is no route, or the store did not open. */
export type ExtraGate = 'no_routes' | 'store_unavailable';

type Shown = 'discovering' | 'starting' | 'relay_missing' | 'auth_failed' | ExtraGate | null;

/**
 * Shows the gate for the connection (or the extra gate the chat screen asks for), or `children` (the chat)
 * when there is nothing in the way. A lost connection is not a gate: what was on screen stays, and the
 * screen marks it stale (and this says so once). The state change is said through the one announcer (topic `state`), including
 * "connected" once a gate has gone away.
 */
export function Gate(p: {
  children: ReactNode;
  gate?: ExtraGate | undefined;
  /** Asked for by the extra gates' key (look for routes again, open the store again). */
  onRecheck?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const { state, starting } = useConnection();
  const [wasGated, setWasGated] = useState(false);

  const shown: Shown =
    state.kind === 'discovering'
      ? 'discovering'
      : state.kind === 'relay_missing'
        ? starting
          ? 'starting'
          : 'relay_missing'
        : state.kind === 'auth_failed'
          ? 'auth_failed'
          : (p.gate ?? null);

  const lost = state.kind === 'lost';
  useEffect(() => {
    if (shown || lost) setWasGated(true);
  }, [shown, lost]);

  // The lost sentence lives here, not in the chat: effects run child first, so a child's 'state' line
  // would be wiped by this component's own `useAnnounce('state', ...)` below.
  const sentence = shown
    ? t(SENTENCE[shown])
    : lost
      ? t('gate.lost')
      : wasGated && state.kind === 'online'
        ? t('gate.connected')
        : '';
  useAnnounce('state', sentence);

  const recheck = p.onRecheck ?? (() => undefined);
  switch (shown) {
    case 'discovering':
      return (
        <GateFrame cord="waiting" word={t('gate.cord.looking')} title={t('gate.discovering.title')}>
          <p>{t('gate.discovering.body')}</p>
        </GateFrame>
      );
    case 'starting':
    case 'relay_missing':
      return <RelayMissing />;
    case 'auth_failed':
      return <AuthFailed />;
    case 'no_routes':
      return <NoRoutes onRecheck={recheck} />;
    case 'store_unavailable':
      return <StoreUnavailable onRetry={recheck} />;
    case null:
      return <>{p.children}</>;
  }
}

const SENTENCE = {
  discovering: 'gate.discovering.title',
  starting: 'gate.starting.title',
  relay_missing: 'gate.missing.title',
  auth_failed: 'gate.auth.title',
  no_routes: 'gate.noRoutes.title',
  store_unavailable: 'gate.store.title',
} as const satisfies Record<NonNullable<Shown>, string>;
