// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { expect } from '../support/fixtures';
import { atRest, designFacts, designViolations } from '../support/measure';
import { LANGS, THEMES, eachScene, lookIn } from '../support/scenes';

/**
 * The machine checks of the Design plan (call ledger): no shadow, no gradient, no corner over 6px; the person
 * and the answer start at one left edge and are not filled apart; the answer is in the Operator ink and the
 * person in Bakelite, and the Operator ink is nowhere else; the four states of a cord are four different
 * drawings; the margin column is 104px (88px below 1100px); a line of prose is at most 68 characters (34
 * full-width ones in Japanese). Each rule is also proven to fire: the second half plants the look the plan
 * refuses, one at a time, on the real screen, and expects it to be named.
 */
const marginFor = (width: number) => (width >= 1100 ? 104 : 88);

const PROSE = ['chat-outcomes', 'chat-long-content', 'chat-ja-prose', 'chat-many', 'chat-empty'];

eachScene(
  {
    title: (s) =>
      `design: ${s.name}: the Design plan's machine checks hold in light and dark, ja and en`,
    pick: (s) => s.kind !== 'gate' || s.name === 'gate-relay-missing',
  },
  async (s, c) => {
    const bad: string[] = [];
    for (const width of [1280, 900]) {
      await c.page.setViewportSize({ width, height: 900 });
      for (const lang of LANGS) {
        for (const theme of THEMES) {
          await lookIn(s, c, theme, lang);
          await atRest(c.page);
          const f = await designFacts(c.page);
          for (const v of designViolations(f, lang, marginFor(width)))
            bad.push(`${theme}/${lang}/${width}: ${v}`);
          if (PROSE.includes(s.name) && s.name !== 'chat-empty' && s.name !== 'chat-many')
            expect(f.edges.user.length + f.edges.answer.length, s.name).toBeGreaterThan(1);
        }
      }
    }
    expect(bad).toEqual([]);
  },
);

eachScene(
  {
    title: () =>
      'design: a cord has four different drawings for unbroken, flowing, cut and unknown, and a word beside each',
    pick: (s) => s.name === 'chat-outcomes',
  },
  async (s, c) => {
    // One more message through the real relay, held midway: the flowing cord beside the other three.
    c.cleanups.push(() => c.rig.upstream.releaseStalled());
    c.rig.upstream.script([
      { kind: 'text', text: 'AAAA BBBB CCCC DDDD', chunks: 4, stallAfterChunks: 3 },
    ]);
    await c.page.getByRole('textbox', { name: 'Message' }).fill('held midway');
    await c.page.getByRole('button', { name: 'Send' }).click();
    await expect(c.page.locator('.fd-cord[data-shape="flowing"]')).toBeVisible();
    const f = await designFacts(c.page);
    expect(designViolations(f, 'en', 104)).toEqual([]);
    const drawn = new Map(f.cords.map((x) => [x.shape, x.parts]));
    expect([...drawn.keys()].sort()).toEqual(['cut', 'flowing', 'solid', 'unknown']);
    expect(new Set(drawn.values()).size).toBe(4);
    // Each state has its own drawing and its own word (never colour alone).
    const words = await c.page.locator('.fd-cord').evaluateAll((els) =>
      els.map((e) => ({
        state: e.getAttribute('data-state'),
        word: (e.querySelector('.fd-cord__word')?.textContent ?? '').trim(),
      })),
    );
    for (const w of words)
      expect(w.word, `the cord of a ${w.state} answer has a word`).not.toBe('');
    const byState = new Map(words.map((w) => [w.state, w.word]));
    expect(byState.get('complete')).toBe('Complete');
    expect(byState.get('partial')).toBe('Cut off');
    expect(byState.get('stopped')).toBe('Stopped');
    expect(byState.get('unknown')).toBe('Result unknown');
    expect(byState.get('failed')).toBe('Failed');
    expect(byState.get('streaming') ?? byState.get('waiting')).toMatch(/Answering|Sending/);
    expect(new Set(byState.values()).size).toBe(byState.size); // no two states share a word
    void s;
  },
);

/** Plants a style (through the CSSOM: the CSP has no inline style) and returns what undoes it. */
async function plant(
  page: Page,
  selector: string,
  props: Record<string, string>,
  nth = 0,
  text?: string,
) {
  await page.evaluate(
    ([sel, p, n, t]) => {
      const el = document.querySelectorAll<HTMLElement>(sel as string)[n as number];
      if (!el) throw new Error(`nothing matches ${String(sel)}`);
      const oldNodes = [...el.childNodes];
      if (t) el.textContent = t as string;
      const old: Record<string, string> = {};
      for (const [k, v] of Object.entries(p as Record<string, string>)) {
        old[k] = el.style.getPropertyValue(k);
        el.style.setProperty(k, v);
      }
      (window as unknown as { __undo: (() => void)[] }).__undo ??= [];
      (window as unknown as { __undo: (() => void)[] }).__undo.push(() => {
        if (t) el.replaceChildren(...oldNodes);
        for (const [k, v] of Object.entries(old)) {
          if (v === '') el.style.removeProperty(k);
          else el.style.setProperty(k, v);
        }
      });
    },
    [selector, props, nth, text] as const,
  );
  return async () =>
    page.evaluate(() => {
      const w = window as unknown as { __undo?: (() => void)[] };
      for (const u of w.__undo?.splice(0) ?? []) u();
    });
}

interface Case {
  name: string;
  selector: string;
  props: Record<string, string>;
  nth?: number;
  text?: string;
  expect: RegExp;
}

const USER = '.fd-entry[data-role="user"]';
const ANSWER = '.fd-entry[data-role="answer"]';
const CASES: Case[] = [
  {
    name: 'a drop shadow',
    selector: `${ANSWER} .fd-entry__body`,
    props: { 'box-shadow': '0 2px 8px rgba(0,0,0,.2)' },
    expect: /^box-shadow: /,
  },
  {
    name: 'an inset shadow (the plan allows none)',
    selector: '.fd-chat__head',
    props: { 'box-shadow': 'inset 3px 0 0 var(--brass)' },
    expect: /^box-shadow: /,
  },
  {
    name: 'a gradient wash',
    selector: `${USER} .fd-entry__body`,
    props: { 'background-image': 'linear-gradient(red, blue)' },
    expect: /^gradient: /,
  },
  {
    name: 'a round bubble',
    selector: `${USER} .fd-entry__body`,
    props: { 'border-radius': '16px' },
    expect: /^corner over 6px: /,
  },
  {
    name: 'a pill',
    selector: `${ANSWER} .fd-entry__body`,
    props: { 'border-radius': '999px' },
    expect: /^corner over 6px: /,
  },
  {
    name: 'the person pushed to the right',
    selector: `${USER} .fd-entry__body`,
    props: { 'margin-inline-start': '40px' },
    expect: /one left edge/,
  },
  {
    name: 'the answer indented',
    selector: `${ANSWER} .fd-entry__body`,
    props: { 'padding-inline-start': '24px' },
    expect: /one left edge/,
  },
  {
    name: 'the person in a filled bubble colour',
    selector: USER,
    props: { 'background-color': '#dde7ff' },
    expect: /filled differently/,
  },
  {
    name: 'the answer on a grey fill',
    selector: `${ANSWER} .fd-entry__col`,
    props: { 'background-color': '#e8e8e8' },
    expect: /filled differently/,
  },
  {
    name: 'the answer in Bakelite',
    selector: `${ANSWER} .fd-entry__body`,
    props: { color: 'var(--bakelite)' },
    expect: /answer body ink .* is not the Operator ink/,
  },
  {
    name: 'the person in Operator ink',
    selector: `${USER} .fd-entry__body`,
    props: { color: 'var(--operator)' },
    expect: /user body ink .* is not Bakelite/,
  },
  {
    name: 'Operator ink on a note of the app',
    selector: `${ANSWER} .fd-note`,
    props: { color: 'var(--operator)' },
    expect: /Operator ink outside the model's text/,
  },
  {
    name: 'Operator ink on a rule line',
    selector: '.fd-chat__head',
    props: { 'border-block-end': '2px solid var(--operator)' },
    expect: /Operator ink outside the model's text/,
  },
  {
    name: 'a model line in another ink',
    selector: `${ANSWER} .fd-entry__body p`,
    props: { color: '#c00' },
    expect: /model text not in the Operator ink/,
  },
  {
    name: 'a margin column of 120px',
    selector: `${USER} .fd-entry__margin`,
    props: { width: '120px', 'flex-basis': '120px' },
    expect: /margin column is/,
  },
  {
    name: 'a line longer than 68 characters',
    selector: `${ANSWER} .fd-entry__body`,
    props: { 'max-inline-size': 'none', 'inline-size': '100%' },
    text: 'the quick brown fox jumps over the lazy dog and keeps running across the page '.repeat(
      4,
    ),
    expect: /a line of \d+ characters/,
  },
];

eachScene(
  {
    title: () =>
      'design: each rule of the plan fires when the look it refuses is planted (controls)',
    pick: (s) => s.name === 'chat-outcomes',
  },
  async (s, c) => {
    void s;
    await c.page.setViewportSize({ width: 1600, height: 900 });
    const clean = designViolations(await designFacts(c.page), 'en', 104);
    expect(clean, 'the untouched screen is clean (the controls start from nothing)').toEqual([]);
    const missed: string[] = [];
    for (const k of CASES) {
      const undo = await plant(c.page, k.selector, k.props, k.nth ?? 0, k.text);
      const v = designViolations(await designFacts(c.page), 'en', 104);
      if (!v.some((x) => k.expect.test(x))) missed.push(`${k.name}: got ${JSON.stringify(v)}`);
      await undo();
      const after = designViolations(await designFacts(c.page), 'en', 104);
      if (after.length > 0) missed.push(`${k.name}: not undone: ${JSON.stringify(after)}`);
    }
    expect(missed).toEqual([]);
  },
);

eachScene(
  {
    title: () =>
      'design: the cord rule fires when two states are drawn alike and when one state is drawn two ways',
    pick: (s) => s.name === 'chat-outcomes',
  },
  async (s, c) => {
    void s;
    const parts = (shape: string, to: string) =>
      c.page.evaluate(
        ([sh, value]) => {
          const was: string[] = [];
          for (const p of document.querySelectorAll(`.fd-cord[data-shape="${sh}"] [data-part]`)) {
            was.push(p.getAttribute('data-part') ?? '');
            p.setAttribute('data-part', value);
          }
          return was;
        },
        [shape, to] as const,
      );
    const restore = (shape: string, was: string[]) =>
      c.page.evaluate(
        ([sh, w]) => {
          const els = document.querySelectorAll(
            `.fd-cord[data-shape="${sh as string}"] [data-part]`,
          );
          els.forEach((e, i) => e.setAttribute('data-part', (w as string[])[i] ?? ''));
        },
        [shape, was] as const,
      );
    expect(designViolations(await designFacts(c.page), 'en', 104)).toEqual([]);
    // The unknown cord drawn with the parts of the unbroken one.
    const was = await parts('unknown', 'wire');
    expect(designViolations(await designFacts(c.page), 'en', 104).join('\n')).toMatch(
      /cord shapes .* look the same/,
    );
    await restore('unknown', was);
    expect(designViolations(await designFacts(c.page), 'en', 104)).toEqual([]);
    // Only the first of the cut cords loses its cross.
    await c.page.evaluate(() => {
      document
        .querySelector('.fd-cord[data-shape="cut"] [data-part="break"]')
        ?.setAttribute('data-part', 'other');
    });
    expect(designViolations(await designFacts(c.page), 'en', 104).join('\n')).toMatch(
      /cord shape cut is drawn 2 ways/,
    );
  },
);
