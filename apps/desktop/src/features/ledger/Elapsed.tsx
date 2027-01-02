// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * How long the call has been going, in whole seconds, in Mono. The number is `now() - since`: `now` is
 * injected, so nothing here reads a wall clock by itself (the timer only asks for a new look once a second).
 * It is plain text, not a live region: a screen reader is not told every second.
 */
export function Elapsed({ since, now }: { since: number; now: () => number }) {
  const { t } = useTranslation();
  const [, look] = useState(0);
  useEffect(() => {
    const id = setInterval(() => look((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  const ms = now() - since;
  const seconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  return (
    <span className="fr-mono fd-elapsed">{t('stamp.elapsed', { seconds: String(seconds) })}</span>
  );
}
