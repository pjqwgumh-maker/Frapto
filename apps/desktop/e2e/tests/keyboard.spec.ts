// SPDX-License-Identifier: Apache-2.0
import { composer, expect, test } from '../support/fixtures';
import { focusables, ringFault, stop, tabOrder } from '../support/focus';
import { eachScene, lookIn, type Scene } from '../support/scenes';
import type { Lang, Theme } from '../support/shoot';

/**
 * The keyboard. Every control on every screen can be reached with Tab, the ring that says where you are is at
 * least 2px wide and at least 3:1 against what it is drawn on (light and dark), a dialog holds focus and gives
 * it back, and Escape stops a stream and leaves the cursor in the composer.
 */
const LOOKS: [Theme, Lang][] = [
  ['light', 'en'],
  ['dark', 'ja'],
];

const reachable = (s: Scene) => s.kind !== 'dialog';

eachScene(
  {
    title: (s) =>
      `keyboard: ${s.name}: every control is reachable and the focus ring is at least 2px`,
    pick: reachable,
  },
  async (s, c) => {
    const faults: string[] = [];
    const widths = s.kind === 'gate' ? [1280] : [1280, 900];
    for (const width of widths) {
      await c.page.setViewportSize({ width, height: 900 });
      for (const [theme, lang] of LOOKS) {
        await lookIn(s, c, theme, lang);
        // The composer has words in it, so Send can be reached too.
        const box = composer(c.page);
        if (
          s.kind === 'chat' &&
          (await box.count()) > 0 &&
          (await box.isEnabled()) &&
          s.name !== 'chat-streaming'
        )
          await box.fill('Hello');
        const where = `${s.name} ${theme}/${lang}/${width}`;
        const should = await focusables(c.page);
        expect(should.length, `${where}: there is something to reach`).toBeGreaterThan(0);
        const order = await tabOrder(c.page);
        const got = new Set(order.map((x) => x.key));
        for (const f of should)
          if (!got.has(f.key))
            faults.push(`${where}: ${f.tag} "${f.name}" is not reached with Tab`);
        for (const st of order) {
          const f = ringFault(st);
          if (f) faults.push(`${where}: ${f}`);
        }
        // Shift+Tab walks the same controls the other way.
        const back = await tabOrder(c.page, { back: true });
        expect(
          back.map((x) => x.key).sort(),
          `${where}: backwards reaches the same controls`,
        ).toEqual(order.map((x) => x.key).sort());
      }
    }
    expect([...new Set(faults)]).toEqual([]);
  },
);

eachScene(
  {
    title: (s) =>
      `keyboard: ${s.name}: Tab stays in the dialog, Escape closes it and focus goes back to where it was opened`,
    pick: (s) => s.kind === 'dialog',
  },
  async (s, c) => {
    const dialog = c.page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const inside = async () => (await stop(c.page))?.inDialog === true;
    expect(await inside(), 'focus starts inside the dialog').toBe(true);
    for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
      await c.page.keyboard.press(key);
      expect(await inside(), `after ${key} focus is still inside the dialog`).toBe(true);
    }
    const order = await tabOrder(c.page);
    expect(order.length).toBeGreaterThan(1);
    for (const st of order) {
      expect(st.inDialog, `"${st.name}" is in the dialog`).toBe(true);
      expect(ringFault(st), st.name).toBe('');
    }
    await c.page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    const back = await stop(c.page);
    expect(back, 'focus is on something, not lost to the page').toBeDefined();
    expect(back!.inDialog).toBe(false);
    // It is the key that opened it: the delete key of the row, or the one that deletes everything.
    expect(back!.name).toMatch(
      s.name === 'dialog-delete' ? /^(Delete|削除)/ : /^(Delete all|すべて削除)/,
    );
  },
);

eachScene(
  {
    title: () => 'keyboard: Escape disconnects a stream and returns focus to the composer',
    pick: (s) => s.name === 'chat-streaming',
  },
  async (s, c) => {
    void s;
    const box = composer(c.page);
    await box.focus();
    await box.press('Escape');
    await expect(
      c.page.locator('article[data-role="answer"] [data-state="stopped"]'),
    ).toBeVisible();
    await expect(c.page.getByRole('button', { name: /^Disconnect/ })).toHaveCount(0);
    await expect(box).toBeFocused();
    // And the composer takes words again, with Send ready.
    await box.fill('Again');
    await expect(c.page.getByRole('button', { name: 'Send' })).toBeEnabled();
  },
);

test('Escape with nothing to stop does nothing', async ({ web: page }) => {
  const box = composer(page);
  await box.focus();
  await box.fill('keep this');
  await box.press('Escape');
  await expect(box).toHaveValue('keep this');
  await expect(box).toBeFocused();
});

eachScene(
  {
    title: () =>
      'keyboard: the ring check fires on a thin ring, a faint ring and no ring (controls)',
    pick: (s) => s.name === 'chat-empty',
  },
  async (s, c) => {
    void s;
    const box = composer(c.page);
    const plant = async (props: Record<string, string>) => {
      await c.page.evaluate((p) => {
        const el = document.querySelector<HTMLElement>('textarea')!;
        for (const [k, v] of Object.entries(p)) el.style.setProperty(k, v, 'important');
      }, props);
      await box.focus();
      return ringFault((await stop(c.page))!);
    };
    expect(await plant({ outline: '2px solid var(--brass)', 'outline-offset': '2px' })).toBe('');
    expect(await plant({ outline: '1px solid var(--brass)' })).toMatch(/ring is 1px/);
    expect(await plant({ outline: '3px solid #f4f1ea', 'outline-offset': '2px' })).toMatch(
      /ring contrast 1\.\d+:1/,
    );
    expect(await plant({ outline: 'none', 'box-shadow': 'none' })).toMatch(/no focus ring/);
  },
);
