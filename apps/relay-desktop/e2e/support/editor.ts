// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';

export const cmContent = (page: Page) => page.locator('.cfg-cm .cm-content');

/** The editor's whole text, as CodeMirror holds it. */
export const docText = (page: Page) =>
  cmContent(page).evaluate((e) => (e as HTMLElement).innerText);

/**
 * Puts text in the way a paste does: CodeMirror handles the event itself. (CDP's insertText
 * goes through the browser's editing code, which writes style attributes the CSP refuses.)
 */
export async function paste(page: Page, text: string) {
  await cmContent(page).evaluate((el, t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
    );
  }, text);
}

export async function replaceAll(page: Page, text: string) {
  await cmContent(page).click();
  await page.keyboard.press('ControlOrMeta+A');
  await paste(page, text);
}

export async function appendToml(page: Page, text: string) {
  await cmContent(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await paste(page, text);
}

/** Save changes, then confirm in the dialog; waits for the saved status. */
export async function saveConfigText(page: Page) {
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page
    .getByRole('dialog', { name: 'Save these changes?' })
    .getByRole('button', { name: 'Save changes' })
    .click();
  await page.getByText(/Saved\. Relay uses the new file/).waitFor();
}
