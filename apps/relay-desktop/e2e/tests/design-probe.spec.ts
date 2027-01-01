// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '@playwright/test';
import { measure } from '../support/measure';

/**
 * The matrix asks `measure().defaults` about every screen; this proves the question can get a "yes":
 * each look the Phase 2b plan refuses, planted on a page that carries the app's stylesheet, is named,
 * and a plain element and a model slip are not. (Styles go in through the CSSOM: the CSP has no
 * inline style.)
 */
async function plant(page: import('@playwright/test').Page, css: Record<string, string>, cls = '') {
  await page.evaluate(
    ([props, klass]) => {
      const host = document.createElement('div');
      host.id = 'planted';
      host.textContent = 'Planted';
      if (klass) host.className = klass;
      for (const [k, v] of Object.entries(props as Record<string, string>))
        host.style.setProperty(k, v);
      document.body.appendChild(host);
    },
    [css, cls] as const,
  );
}

const CASES: [string, Record<string, string>, RegExp][] = [
  ['upper-case labels', { 'text-transform': 'uppercase' }, /text-transform uppercase/],
  ['a drop shadow', { 'box-shadow': '0 2px 8px rgba(0,0,0,.2)' }, /drop shadow/],
  ['a gradient wash', { 'background-image': 'linear-gradient(red, blue)' }, /gradient wash/],
  [
    'a round speech bubble',
    { 'border-radius': '16px', width: '200px', height: '60px' },
    /bubble corner/,
  ],
  ['a big numeral', { 'font-size': '64px' }, /64px type/],
  ['the Operator ink on something else', { color: 'var(--operator)' }, /Operator ink in color/],
];

for (const [name, css, re] of CASES) {
  test(`names ${name}`, async ({ page }) => {
    await page.goto('/');
    await plant(page, css);
    const m = await measure(page);
    expect(m.defaults.join('\n')).toMatch(re);
  });
}

test('does not name a plain box, an inset selection bar, a lamp, or the ink inside a model slip', async ({
  page,
}) => {
  await page.goto('/');
  await plant(page, { 'box-shadow': 'inset 3px 0 0 var(--brass)' });
  await plant(page, { 'border-radius': '50%', width: '10px', height: '10px', background: 'red' });
  await page.evaluate(() => {
    const slip = document.createElement('article');
    slip.className = 'fr-slip';
    const w = document.createElement('span');
    w.className = 'fr-provenance';
    w.textContent = 'Assistant';
    w.style.setProperty('color', 'var(--operator)');
    slip.appendChild(w);
    document.body.appendChild(slip);
  });
  const m = await measure(page);
  expect(m.defaults).toEqual([]);
});
