// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import type { FakeUpstream } from '@frapto/relay-testkit';
import type { Watch } from './secrets';

/** The answer entries of the ledger, oldest first. */
export const answers = (page: Page) => page.locator('article[data-role="answer"]');

/** The chat calls a scripted upstream has received, in order (its `requests` without the model-list calls). */
export const chatCalls = (u: FakeUpstream) =>
  u.requests.filter((r) => r.path === '/v1/chat/completions');

/** The chat POSTs the PAGE made, as the browser recorded them (a CORS preflight has another method). */
export const pagePosts = (w: Watch) =>
  w.requests.filter(
    (r) => r.method === 'POST' && new URL(r.url).pathname === '/v1/chat/completions',
  );
