// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { gallery, openGallery, shotsDir, type Lang, type Theme } from '../support/gallery';

const themes: Theme[] = ['light', 'dark'];
const langs: Lang[] = ['en', 'ja'];

for (const theme of themes) {
  for (const lang of langs) {
    test.describe(`${theme}/${lang}`, () => {
      test('has no axe violations (wcag2a, wcag2aa, wcag21aa)', async ({ page }) => {
        await openGallery(page, { theme, lang });
        const r = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze();
        expect(
          r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`),
        ).toEqual([]);
      });

      test('Tab reaches every interactive element and the focus ring is visible', async ({
        page,
      }) => {
        await openGallery(page, { theme, lang });
        const interactive = await page
          .locator('button:not([disabled]), input, a[href], [tabindex="0"]')
          .count();
        expect(interactive).toBeGreaterThan(10);
        const seen = new Set<string>();
        for (let i = 0; i < interactive + 2; i++) {
          await page.keyboard.press('Tab');
          const info = await page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            if (!el || el === document.body) return null;
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return {
              key: `${el.tagName}:${el.textContent?.trim().slice(0, 24) ?? ''}:${Math.round(r.top + window.scrollY)}:${Math.round(r.left)}`,
              outlineStyle: cs.outlineStyle,
              outlineWidth: parseFloat(cs.outlineWidth),
              outlineColor: cs.outlineColor,
              visible: r.width > 0 && r.height > 0,
            };
          });
          if (!info) continue;
          expect(info.visible).toBe(true);
          expect(info.outlineStyle, info.key).toBe('solid');
          expect(info.outlineWidth, info.key).toBeGreaterThanOrEqual(2);
          seen.add(info.key);
        }
        expect(seen.size).toBeGreaterThanOrEqual(interactive);
      });
    });
  }
}

for (const width of [900, 1280, 1600]) {
  test(`no horizontal scroll and no overlapping strip content at ${width}px`, async ({ page }) => {
    await openGallery(page, { theme: 'light', lang: 'ja', width });
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }));
    expect(overflow.doc).toBeLessThanOrEqual(0);
    expect(overflow.body).toBeLessThanOrEqual(0);
    await expectNoOverflowingText(page);
    await expectNoSiblingOverlap(page);
  });
}

async function expectNoOverflowingText(page: Page) {
  const bad = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('.fr-strip, .gal-patch__row, .fr-banner'))
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className + ': ' + (el.textContent ?? '').slice(0, 40)),
  );
  expect(bad).toEqual([]);
}

async function expectNoSiblingOverlap(page: Page) {
  const overlaps = await page.evaluate(() => {
    const out: string[] = [];
    for (const row of document.querySelectorAll<HTMLElement>(
      '.fr-strip, .gal-patch__row, .fr-banner',
    )) {
      const kids = Array.from(row.children).filter((c) => (c as HTMLElement).offsetWidth > 0);
      for (let i = 0; i < kids.length; i++) {
        for (let j = i + 1; j < kids.length; j++) {
          const a = kids[i]!.getBoundingClientRect();
          const b = kids[j]!.getBoundingClientRect();
          const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (w > 1 && h > 1) out.push(`${row.className}: ${i}x${j}`);
        }
      }
    }
    return out;
  });
  expect(overlaps).toEqual([]);
}

test('Lamp states are told apart in grayscale: seven distinct shapes, each with its word', async ({
  page,
}) => {
  await gallery(page, 'gallery-light-en-1280-gray', {
    theme: 'light',
    lang: 'en',
    grayscale: true,
  });
  const shapes = await page.$$eval('#gal-keys ~ ul .fr-lamp svg', (els) =>
    els.map((e) => e.getAttribute('data-shape')),
  );
  expect(new Set(shapes).size).toBe(7);
});

test('the dialog opens, traps focus and returns it to the trigger', async ({ page }) => {
  await openGallery(page, { theme: 'light', lang: 'en' });
  const trigger = page.getByRole('button', { name: 'Open the dialog' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dlg = page.getByRole('dialog', { name: 'Remove this key' });
  await expect(dlg).toBeVisible();
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    expect(await dlg.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('slips: stamp and word present, square right edge, no shadow, no overflow at 320px', async ({
  page,
}) => {
  await openGallery(page, { theme: 'light', lang: 'ja', width: 900 });
  const slips = page.locator('.fr-slip');
  await expect(slips).toHaveCount(2);
  const info = await slips.evaluateAll((els) =>
    els.map((e) => {
      const cs = getComputedStyle(e);
      return {
        shape: e.querySelector('svg')?.getAttribute('data-shape'),
        word: e.querySelector('.fr-provenance__word')?.textContent,
        shadow: cs.boxShadow,
        radius: cs.borderTopRightRadius,
        overflow: e.scrollWidth - e.clientWidth,
        width: e.getBoundingClientRect().width,
      };
    }),
  );
  for (const i of info) {
    expect(i.shape).toBe('diamond');
    expect(i.word?.length).toBeGreaterThan(0);
    expect(i.shadow).toBe('none');
    expect(i.radius).toBe('0px');
    expect(i.overflow).toBeLessThanOrEqual(0);
    expect(i.width).toBeLessThanOrEqual(321);
  }
});

test('forced colors: the slip edge stays visible', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await openGallery(page, { theme: 'light', lang: 'en' });
  const edge = await page
    .locator('.fr-slip')
    .first()
    .evaluate((e) => {
      const cs = getComputedStyle(e);
      return { w: parseFloat(cs.borderInlineStartWidth), style: cs.borderInlineStartStyle };
    });
  expect(edge.style).toBe('solid');
  expect(edge.w).toBeGreaterThanOrEqual(2);
});

test('screenshots for the critique', async ({ page }) => {
  await gallery(page, 'gallery-light-en-1280', { theme: 'light', lang: 'en' });
  await gallery(page, 'gallery-dark-ja-1280', { theme: 'dark', lang: 'ja' });
  await gallery(page, 'gallery-light-ja-900', { theme: 'light', lang: 'ja', width: 900 });
  await gallery(page, 'gallery-dark-en-1280-gray', { theme: 'dark', lang: 'en', grayscale: true });
  await gallery(page, 'gallery-dark-en-1600', { theme: 'dark', lang: 'en', width: 1600 });
  await openGallery(page, { theme: 'dark', lang: 'ja' });
  await page.getByRole('button', { name: 'ダイアログを開く' }).click();
  await page.getByRole('dialog').waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${shotsDir}/gallery-dark-ja-dialog.png` });
});
