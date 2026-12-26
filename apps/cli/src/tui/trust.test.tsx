// SPDX-License-Identifier: Apache-2.0
//
// /trust: what the project asks to be trusted with, shown on request, default no. Only an explicit y after a quiet
// moment records anything; paste, early keys, Enter and Esc never do.
import { afterEach, describe, expect, it } from 'vitest';
import { PASTE_END, PASTE_START } from './paste-guard.ts';
import { App } from './App.tsx';
import { detectTheme } from './theme.ts';
import { createFakeHost, renderForTest, type FakeHost, type TestRender } from './testing.tsx';
import type { TrustOffer } from './trust-offers.ts';

const richTheme = detectTheme({ LANG: 'en_US.UTF-8' }, { isTTY: true, getColorDepth: () => 24 });
const plainTheme = detectTheme(
  { LANG: 'en_US.UTF-8', INK_SCREEN_READER: 'true' },
  { isTTY: true, getColorDepth: () => 24 },
);
let live: TestRender[] = [];
afterEach(() => {
  for (const r of live) r.unmount();
  live = [];
});

function mountApp(
  host: FakeHost,
  o: { guard?: number; rows?: number; columns?: number } = {},
): TestRender {
  const r = renderForTest(
    <App
      host={host}
      theme={richTheme}
      onExit={() => undefined}
      approvalGuardMs={o.guard ?? 0}
      batchMs={0}
    />,
    { columns: o.columns ?? 80, rows: o.rows ?? 40 },
  );
  live.push(r);
  return r;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

const projectOffer = (summary = 'allow run_command: ls *'): TrustOffer => ({
  kind: 'project',
  key: '/work/project',
  sha256: SHA,
  summary,
});
const instrOffer = (preview = 'Always use tabs.'): TrustOffer => ({
  kind: 'instructions',
  key: 'instructions:/work/project',
  sha256: SHA,
  files: [{ label: 'project:FRAPTO.md', bytes: 16, truncated: false, preview, hidden: 0 }],
});

async function open(
  offers: TrustOffer[],
  o: { guard?: number; rows?: number; columns?: number } = {},
): Promise<{ r: TestRender; host: FakeHost }> {
  const host = createFakeHost();
  host.offers = offers;
  const r = mountApp(host, { guard: 500, ...o });
  await r.press('/trust');
  await r.press('\r');
  await r.settle();
  return { r, host };
}

describe('/trust', () => {
  it('says so when nothing waits', async () => {
    const { r, host } = await open([]);
    expect(r.screen()).toContain('Nothing in this project is waiting for trust');
    expect(host.calls).not.toContain('trust');
  });

  it('shows the rules and the instructions, and nothing is recorded by showing them', async () => {
    const { r, host } = await open([projectOffer(), instrOffer()]);
    const s = r.screen();
    expect(s).toContain('Trust this project?');
    expect(s).toContain('allow run_command: ls *');
    expect(s).toContain('project:FRAPTO.md');
    expect(s).toContain('Always use tabs.');
    expect(s).toContain('a1b2c3d4e5f60718');
    expect(host.calls).not.toContain('trust');
  });

  it('is default no: Enter, Esc, n and early y change nothing, and the question closes', async () => {
    for (const k of ['\r', '\x1b', 'n']) {
      const { r, host } = await open([projectOffer()]);
      await sleep(600);
      await r.press(k);
      await r.settle(60);
      expect(host.calls, JSON.stringify(k)).not.toContain('trust');
      expect(r.screen(), JSON.stringify(k)).not.toContain('Trust this project?');
    }
    const { r, host } = await open([projectOffer()]);
    await r.press('y'); // inside the quiet period
    await sleep(100);
    expect(host.calls).not.toContain('trust');
    expect(r.screen()).toContain('Trust this project?');
  });

  it('y after the quiet period records trust and says the session was opened again', async () => {
    const { r, host } = await open([projectOffer()]);
    await sleep(600);
    await r.press('y');
    await sleep(80);
    await r.settle();
    expect(host.calls).toContain('trust');
    expect(r.screen()).toContain('Trusted.');
    expect(r.screen()).not.toContain('Trust this project?');
  });

  it('a failing trust is an error notice, not a crash', async () => {
    const { r, host } = await open([projectOffer()]);
    host.trustFails = 'disk full';
    await sleep(600);
    await r.press('y');
    await sleep(80);
    await r.settle();
    expect(r.screen()).toContain('disk full');
  });

  it('there is no "always": a does nothing, and no key but y says yes', async () => {
    const { r, host } = await open([projectOffer()]);
    await sleep(1300);
    for (const k of ['a', 'Y\x00', ' ', '\t']) await r.press(k);
    await sleep(100);
    expect(host.calls).not.toContain('trust');
  });

  it('a paste cannot answer it, with the end marker or without', async () => {
    const { r, host } = await open([projectOffer()]);
    await sleep(600);
    await r.stdin.write(`${PASTE_START}y${PASTE_END}y${PASTE_END}`);
    await sleep(60);
    await r.stdin.write(`${PASTE_START}junk${PASTE_END}\r`);
    await sleep(300);
    expect(host.calls).not.toContain('trust');
  });

  it('what the project wrote is shown scrubbed: no control or bidi characters reach the screen', async () => {
    const { r } = await open([instrOffer('ok\u001b[2Jevil \u202Egnp.exe\u0007 end')]);
    const raw = r.terminal.raw.join('');
    expect(raw).not.toContain('\u001b[2J');
    expect(raw).not.toContain('\u202e');
    expect(raw).not.toContain('\u0007');
    expect(r.screen()).toContain('evil');
  });

  it('a long text is cut to the screen, marked, and y waits until the end was read in the pager', async () => {
    const lines = Array.from({ length: 80 }, (_, i) => `rule-${String(i).padStart(2, '0')}`);
    const { r, host } = await open([projectOffer(lines.join('\n'))], { rows: 24 });
    expect(r.screen()).toContain('lines hidden');
    expect(r.screen()).toContain('Trust this project?');
    await sleep(600);
    await r.press('y'); // not read: no
    await sleep(100);
    expect(host.calls).not.toContain('trust');
    await r.press('v');
    await r.press('\x1b[F'); // End
    await sleep(600);
    expect(r.screen()).toContain('rule-79');
    await r.press('y');
    await sleep(80);
    await r.settle();
    expect(host.calls).toContain('trust');
  });

  it('plain mode: every row of the question carries the program-only mark and says nothing is trusted unless y', async () => {
    const host = createFakeHost();
    host.offers = [projectOffer('allow run_command: ls *')];
    const r = renderForTest(
      <App
        host={host}
        theme={plainTheme}
        onExit={() => undefined}
        approvalGuardMs={500}
        batchMs={0}
      />,
      { columns: 80, rows: 30, screenReader: true },
    );
    await r.press('/trust');
    await r.press('\r');
    await r.settle();
    const all = r.screen().split('\n');
    const rows = all.slice(
      all.findIndex((l) => l.startsWith('[GATE]')),
      -1,
    );
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.every((l) => l.startsWith('[GATE]'))).toBe(true);
    expect(rows.join('\n')).toContain('unless you press y');
    live.push(r);
  });
});
