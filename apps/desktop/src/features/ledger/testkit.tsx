// SPDX-License-Identifier: Apache-2.0
import { act } from '@testing-library/react';
import { currentAnnouncer } from '../../app/live/announcer';
import { i18n } from '../../i18n';
import type { TurnState } from '../../chat/turn';
import type { Entry } from '../../store/types';

/** 2027-01-02 12:00 UTC: the clock every ledger test runs on. */
export const NOW = Date.UTC(2027, 0, 2, 12, 0, 0);
export const MINUTE = 60_000;
export const CONV = '00000000-0000-4000-8000-000000000001';

/** A stored entry. `n` orders them (one minute apart, ending 20 minutes before NOW). */
export function entry(
  n: number,
  role: Entry['role'],
  text: string,
  status: Entry['status'] = 'complete',
  over: Partial<Entry> = {},
): Entry {
  return {
    id: `00000000-0000-4000-8000-${(0x1000 + n).toString(16).padStart(12, '0')}`,
    conversationId: CONV,
    seq: n,
    role,
    text,
    status,
    createdAt: NOW - (20 - n) * MINUTE,
    ...over,
  };
}

export const turn = (over: Partial<TurnState> = {}): TurnState => ({
  status: 'streaming',
  text: '',
  truncated: false,
  ...over,
});

export async function setLang(lang: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
}

/** What the announcer has said, after the current task. */
export async function spoken() {
  await act(async () => {
    await Promise.resolve();
  });
  currentAnnouncer().flush();
  return currentAnnouncer().spoken();
}

/** How many separate updates the one live region has had. */
export function updates(): number {
  return Number(currentAnnouncer().element?.getAttribute('data-count') ?? '0');
}
