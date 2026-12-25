// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { installTauriShim, test, expect } from '../support/fixtures';
import { SCREENS, visit, heal, type Lang, type Theme } from '../support/audit';
import { measure } from '../support/measure';
import { baseConfig } from '../support/relay';
import { RICH_VALUES, richConfig, richExtra, seedRich } from '../support/rich';

/**
 * Task 16: axe (WCAG 2.0/2.1 A and AA) on every screen and dialog of the audit list, light and dark,
 * and both languages. The exceptions live in one table (the `axeSkip` of a screen in support/audit.ts,
 * each with its reason); an empty table is the expected state. Reduced motion is checked here too:
 * with it on, nothing may be animating on any screen.
 */
const COMBOS: [Theme, Lang][] = [
  ['light', 'en'],
  ['dark', 'ja'],
  ['dark', 'en'],
  ['light', 'ja'],
];
const WIDTH = 1280;

for (const data of ['rich', 'empty'] as const) {
  test.describe(`a11y (${data} relay)`, () => {
    test.use({ relayExtra: data === 'rich' ? richExtra : '' });
    for (const s of SCREENS.filter((x) => x.data === data)) {
      test(`${s.name}`, async ({ context, page, relay, watch }) => {
        test.setTimeout(180_000);
        const config = data === 'rich' ? richConfig : (p: number) => baseConfig(p);
        for (const v of Object.values(RICH_VALUES)) watch.secret(v, 'key');
        if (s.mode === 'app') await installTauriShim(context, relay);
        if (data === 'rich') await seedRich(relay);
        const found: string[] = [];
        for (const [theme, lang] of COMBOS) {
          await visit(page, s, { relay, theme, lang, width: WIDTH });
          const skip = (s.axeSkip ?? []).map((x) => x.rule);
          const r = await new AxeBuilder({ page })
            .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
            .disableRules(skip)
            .analyze();
          for (const v of r.violations)
            found.push(
              `${s.name} ${theme}/${lang} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`,
            );
          await heal(s, relay, config(relay.port));
        }
        expect(found).toEqual([]);
      });
    }
  });
}

test.describe('reduced motion', () => {
  test.use({ relayExtra: richExtra });
  for (const s of SCREENS.filter((x) => x.data === 'rich' && x.mode === 'app')) {
    test(`${s.name}: nothing animates`, async ({ context, page, relay }) => {
      test.setTimeout(120_000);
      await installTauriShim(context, relay);
      await seedRich(relay);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await visit(page, s, { relay, theme: 'light', lang: 'en', width: WIDTH });
      expect((await measure(page)).running).toEqual([]);
      await heal(s, relay, richConfig(relay.port));
    });
  }
});
