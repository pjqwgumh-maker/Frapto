// SPDX-License-Identifier: Apache-2.0
//
// Text that a model, a tool or an upstream controls must not reach a person's terminal as control sequences: no OSC 52
// (clipboard), OSC 8 (links), CSI (screen clearing), BEL or bidi overrides - in -p (stdout, stderr, JSON) and in the
// TUI on a pty (the raw bytes), where the approval screen shows a command that holds an escape and the relay token.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  call,
  disposeAll,
  killMarker,
  PAST_APPROVAL_GUARD_MS,
  say,
  scanText,
  startStack,
  sleepMarker,
  type Stack,
} from './helpers.ts';
import { spawnPty, type PtySession } from './pty.ts';

afterEach(disposeAll);

const ESC = '\x1b';
const BEL = '\x07';
/** One of each: clipboard write, screen clear, link, bell, right-to-left override, isolate, C1 CSI. */
const HOSTILE =
  `${ESC}]52;c;ZXZpbCBjbGlwYm9hcmQ=${BEL}${ESC}[2J${ESC}[31mred${ESC}[0m` +
  `${ESC}]8;;http://evil.test${ESC}\\click${ESC}]8;;${ESC}\\ ${BEL} \u202eevil\u202c \u2066x\u2069 \x9b2J`;

/** A byte that a terminal would act on (everything but tab and newline), or a bidi control. */
// eslint-disable-next-line no-control-regex
const HAZARD = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const hazards = (text: string): string[] =>
  [...text]
    .filter((c) => HAZARD.test(c))
    .map((c) => `U+${c.codePointAt(0)!.toString(16).padStart(4, '0')}`);

describe('the scan itself', () => {
  it('sees every kind of hostile byte, and nothing in ordinary text', () => {
    expect(new Set(hazards(HOSTILE))).toEqual(
      new Set(['U+001b', 'U+0007', 'U+202e', 'U+202c', 'U+2066', 'U+2069', 'U+009b']),
    );
    expect(hazards('plain text\twith a tab\nand 日本語 and ünïcode')).toEqual([]);
  });
});

describe('-p', () => {
  it('a model answer full of control sequences reaches stdout (text and JSON) only as text', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    for (const format of ['text', 'json']) {
      s.up.script([say(`before ${HOSTILE} after`)]);
      const r = await s.run(['-p', '--output-format', format, 'hello'], { cwd });
      expect(r.code).toBe(0);
      const shown =
        format === 'json' ? (JSON.parse(r.stdout) as { result: string }).result : r.stdout;
      expect(hazards(shown), format).toEqual([]);
      expect(hazards(r.stdout), format).toEqual([]);
      expect(shown).toContain('before');
      expect(shown).toContain('after');
      expect(shown).toContain('click'); // the visible text of the link survives, the link does not
      expect(hazards(r.stderr)).toEqual([]);
    }
  });

  it('an error text from the upstream (and --verbose lines) reach stderr only as text', async () => {
    const s = await startStack();
    s.up.script([
      {
        kind: 'http_error',
        status: 400,
        body: { error: { message: `rejected ${HOSTILE} end`, type: 'x' } },
      },
    ]);
    const r = await s.run(['-p', '--verbose', 'hello'], { cwd: s.workspace() });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/frapto: error:/);
    expect(hazards(r.stderr)).toEqual([]);
    expect(hazards(r.stdout)).toEqual([]);
  });

  it('a tool name the model makes up, and a relay warning, reach stderr (--verbose) only as text', async () => {
    const s = await startStack();
    s.up.script([call(`no_such_tool${HOSTILE}`, {}), say('done')]);
    const r = await s.run(['-p', '--verbose', 'hello'], { cwd: s.workspace() });
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/\[tool\]/);
    expect(hazards(r.stderr)).toEqual([]);
    expect(hazards(r.stdout)).toEqual([]);
  });

  it('what a command prints, and a file name, are only ever sent to the model, never to the terminal', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    s.up.script([
      call('run_command', { command: `printf '%b' '\\033]52;c;ZXZpbA==\\007\\033[2Jtool-output'` }),
      call('run_command', {
        command: `touch "$(printf 'name\\033[2J\\033]52;c;ZXZpbA==\\007')" && ls`,
      }),
      say('done'),
    ]);
    const r = await s.run(['-p', '--approval', 'full-auto', '--verbose', 'go'], { cwd });
    expect(r.code).toBe(0);
    expect(hazards(r.stdout)).toEqual([]);
    expect(hazards(r.stderr)).toEqual([]);
  });
});

describe('the TUI on a pty', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const markers: string[] = [];
  afterEach(() => {
    for (const m of markers.splice(0)) killMarker(m);
  });

  async function start(s: Stack, cwd: string): Promise<PtySession> {
    const p = await spawnPty([], { cwd, env: s.env() });
    await p.until((x) => x.includes('frapto'), 'the welcome');
    await p.ready(); // raw mode comes after the first frame
    return p;
  }

  it('the raw bytes carry no clipboard, link, clear or bell sequence from the model; the approval screen announces the hidden characters and hides the token', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'note.txt': 'x\n' });
    const marker = sleepMarker();
    markers.push(marker);
    // a command whose text holds an escape, a bell, a bidi override and the relay token
    const command = `echo ${ESC}]52;c;ZXZpbA==${BEL} \u202e ${s.relay.token} # ${marker}`;
    s.up.script([
      say(`model says ${HOSTILE} end`, { chunks: 7 }),
      call('run_command', { command }),
      say('second answer'),
    ]);
    const p = await start(s, cwd);
    await p.write('first');
    await p.write('\r');
    await p.until((x) => x.includes('end'), 'the first answer');
    await p.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');
    await p.write('run it');
    await p.write('\r');
    await p.until((x) => x.includes('Approval needed'), 'the gate');
    const gate = p.screen();
    expect(gate).toMatch(/hidden or control characters in this action/); // the hazard is announced, not obeyed
    expect(gate).toContain('[redacted]'); // and the token inside the command is masked
    expect(gate).not.toContain(s.relay.token);
    await sleep(PAST_APPROVAL_GUARD_MS);
    await p.write('n');
    await p.until((x) => x.includes('second answer'), 'the second answer');
    await p.write('\x04');
    expect((await p.exit).code).toBe(0);

    const raw = p.raw();
    // the program's own sequences are CSI and a few private modes; none of these may come from the text
    expect(raw).not.toContain(`${ESC}]`); // no OSC at all: no clipboard, no link, no title
    expect(raw).not.toContain(BEL);
    expect(raw).not.toContain(`${ESC}[2J`);
    expect(raw).not.toContain('\x9b');
    expect(hazards(raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, ''))).toEqual([]); // nothing else but the program's CSI
    expect(raw).toContain('click');
    expect(scanText('pty', raw, s.needles())).toEqual([]);
    expect(readFileSync(join(cwd, 'note.txt'), 'utf8')).toBe('x\n');
  });
});
