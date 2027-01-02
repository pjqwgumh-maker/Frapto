// SPDX-License-Identifier: Apache-2.0
import { act } from '@testing-library/react';
import { currentAnnouncer } from '../../app/live/announcer';
import { i18n } from '../../i18n';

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

export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
