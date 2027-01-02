// SPDX-License-Identifier: Apache-2.0
import type { BrowserContext, Page } from '@playwright/test';

/**
 * Content-Security-Policy violations. One init script per context records every `securitypolicyviolation`
 * twice: in `window.__fdCsp` (what `securityViolations(page)` reads, for a step inside a test) and as a
 * console line with a fixed mark (what the context-wide tally in secrets.ts reads: it survives a reload and
 * covers every page). Each is `<violated directive> <blocked URI>`.
 */
export const VIOLATION_MARK = 'FRAPTO-CSP-VIOLATION ';

export async function collectSecurityViolations(context: BrowserContext): Promise<void> {
  await context.addInitScript((mark) => {
    const w = window as unknown as { __fdCsp: string[] };
    w.__fdCsp = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      const line = `${e.violatedDirective} ${e.blockedURI}`;
      w.__fdCsp.push(line);
      console.error(`${mark}${line}`);
    });
  }, VIOLATION_MARK);
}

/** The violations this page has seen since it was loaded. */
export function securityViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __fdCsp?: string[] }).__fdCsp ?? []);
}
