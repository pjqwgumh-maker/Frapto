// SPDX-License-Identifier: Apache-2.0
import { expect } from '@playwright/test';
import { installTauriShim, test } from '../support/fixtures';
import { COMBOS, SCREENS, WIDTHS, heal, shotPath, visit } from '../support/audit';
import { measure } from '../support/measure';
import { baseConfig } from '../support/relay';
import { RICH_VALUES, richConfig, richExtra, seedRich } from '../support/rich';

/**
 * The plan's Task 16 matrix: every screen x light|dark x ja|en x 900|1280|1600, drawn from a real
 * relay with fallback history, a resting key, a turned-off key, an unresolved reference and long
 * names. Each picture is written to e2e/__shots__ (not committed) for the review in the followups
 * doc; here only what a machine can judge is asserted: no sideways scroll, no clipped text, no
 * covered boxes.
 */
for (const data of ['rich', 'empty'] as const) {
  test.describe(`matrix (${data} relay)`, () => {
    test.use({ relayExtra: data === 'rich' ? richExtra : '' });
    for (const s of SCREENS.filter((x) => x.data === data)) {
      test(`${s.name}`, async ({ context, page, relay, watch }) => {
        test.setTimeout(180_000);
        const config = data === 'rich' ? richConfig : (p: number) => baseConfig(p);
        for (const v of Object.values(RICH_VALUES)) watch.secret(v, 'key');
        if (s.mode === 'app') await installTauriShim(context, relay);
        if (data === 'rich') await seedRich(relay);
        const problems: string[] = [];
        for (const [theme, lang] of COMBOS) {
          for (const width of WIDTHS) {
            const tag = `${s.name} ${theme}/${lang}/${width}`;
            // A hung step names itself instead of eating the whole test budget.
            const step = <T>(what: string, p: Promise<T>) =>
              Promise.race([
                p,
                new Promise<never>((_, rej) =>
                  setTimeout(() => rej(new Error(`${tag}: ${what} did not finish in 45s`)), 45_000),
                ),
              ]);
            await step('opening', visit(page, s, { relay, theme, lang, width }));
            await step(
              'screenshot',
              page.screenshot({ path: shotPath(s.name, theme, lang, width), fullPage: true }),
            );
            const m = await step('measuring', measure(page));
            for (const k of ['hscroll', 'clipped', 'overlap', 'defaults'] as const)
              for (const x of m[k]) problems.push(`${tag} ${k}: ${x}`);
            // the page really is in the combination asked for
            expect(
              await step('lang', page.locator('html').getAttribute('lang', { timeout: 10_000 })),
            ).toBe(lang);
            expect(
              await step(
                'theme',
                page.locator('html').getAttribute('data-theme', { timeout: 10_000 }),
              ),
            ).toBe(theme);
            await step('healing', heal(s, relay, config(relay.port)));
          }
        }
        expect(problems).toEqual([]);
      });
    }
  });
}
