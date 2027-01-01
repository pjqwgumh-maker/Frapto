// SPDX-License-Identifier: Apache-2.0
import { currentAnnouncer } from '../app/live/announcer';

/** What the app's one live region says now, after everything offered so far has been spoken. */
export function spoken(): string {
  currentAnnouncer().flush();
  return currentAnnouncer().spoken();
}

/** How many updates the region has had: unchanged means nothing new was said. */
export function updates(): number {
  return Number(currentAnnouncer().element?.getAttribute('data-count') ?? 0);
}
