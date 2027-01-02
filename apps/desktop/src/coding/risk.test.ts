// SPDX-License-Identifier: Apache-2.0
// riskOf (plan D10): the level of an approval request, computed here from the tool and the request's own flags.
import { describe, expect, it } from 'vitest';
import { req } from './approval/testkit';
import { riskDetail, riskKey, riskOf, riskShape, RISK_LABEL_KEY, type RiskLevel } from './risk';

const BASE: Record<string, RiskLevel> = {
  read_file: 'low',
  list_dir: 'low',
  glob: 'low',
  grep: 'low',
  write_file: 'medium',
  edit_file: 'medium',
  run_command: 'high',
  generate_image: 'high',
  generate_video: 'high',
  mcp__srv__do: 'high',
  mcp__: 'high',
};
const clean = (tool: string, over: Record<string, unknown> = {}) =>
  req({
    tool,
    summary: { summary: 's', paths: ['a.txt'] },
    canRemember: true,
    hazards: 0,
    nonAscii: 0,
    ...over,
  });
const UP: Record<RiskLevel, RiskLevel> = { low: 'medium', medium: 'high', high: 'high' };

describe('riskOf: the base level of each tool', () => {
  it.each(Object.entries(BASE))('%s is %s when nothing else is wrong', (tool, level) => {
    expect(riskOf(clean(tool))).toBe(level);
  });

  it.each([
    'unknown_tool',
    '',
    ' read_file',
    'read_file ',
    'READ_FILE',
    'read_file\n',
    'MCP__a__b',
  ])('a tool name that is not exactly one of the closed list (%j) is high', (tool) => {
    expect(riskOf(clean(tool))).toBe('high');
  });

  it('a very long or hostile tool name is high, and is not looked up as a property', () => {
    for (const tool of [
      'x'.repeat(100_000),
      '\u202eread_file',
      'read_file\u0000',
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
    ])
      expect(riskOf(clean(tool)), tool.slice(0, 20)).toBe('high');
  });
});

describe('riskOf: one step up for anything that hides or cuts the action', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['hazards', { hazards: 1 }],
    ['nonAscii', { nonAscii: 2 }],
    ['previewIncomplete', { summary: { summary: 's', paths: [], previewIncomplete: true } }],
    ['canRemember false', { canRemember: false }],
  ];
  for (const [name, over] of cases) {
    it.each(['read_file', 'grep', 'write_file', 'edit_file', 'run_command', 'generate_image'])(
      `${name} raises %s by exactly one step (high stays high)`,
      (tool) => {
        expect(riskOf(clean(tool, over))).toBe(UP[BASE[tool]!]);
      },
    );
  }

  it('several reasons together still raise by one step only (medium, not high, for a read)', () => {
    expect(
      riskOf(
        clean('read_file', {
          hazards: 5,
          nonAscii: 5,
          canRemember: false,
          summary: { summary: 's', paths: [], previewIncomplete: true },
        }),
      ),
    ).toBe('medium');
  });

  it('a count that is not exactly 0 counts as a hazard (fail closed)', () => {
    for (const bad of [1, -1, 0.5, NaN, Infinity, '0', '', null, undefined, {}, [], true]) {
      expect(riskOf(clean('read_file', { hazards: bad })), String(bad)).toBe('medium');
      expect(riskOf(clean('read_file', { nonAscii: bad })), String(bad)).toBe('medium');
    }
  });

  it('canRemember must be exactly false-free: anything but true raises', () => {
    for (const bad of [false, undefined, null, 'true', 1, 0, {}])
      expect(riskOf(clean('read_file', { canRemember: bad })), String(bad)).toBe('medium');
  });

  it('previewIncomplete must be exactly absent or false: anything else raises', () => {
    for (const bad of [true, 'no', 0, 1, null, {}])
      expect(
        riskOf(
          clean('read_file', { summary: { summary: 's', paths: [], previewIncomplete: bad } }),
        ),
        String(bad),
      ).toBe('medium');
    expect(riskOf(clean('read_file', { summary: { summary: 's', paths: [] } }))).toBe('low');
    expect(
      riskOf(
        clean('read_file', { summary: { summary: 's', paths: [], previewIncomplete: false } }),
      ),
    ).toBe('low');
  });

  it('hidden characters the server left in the shown text raise it, even when it counted none', () => {
    for (const bad of ['a\u202eb', 'a\u0000b', 'a\u001b[31mb', 'a\u200bb', 'a\ufeffb']) {
      expect(riskOf(clean('read_file', { summary: { summary: bad, paths: [] } })), bad).toBe(
        'medium',
      );
      expect(riskOf(clean('read_file', { summary: { summary: 's', paths: [bad] } })), bad).toBe(
        'medium',
      );
      expect(
        riskOf(clean('run_command', { summary: { summary: 's', paths: [], command: bad } })),
        bad,
      ).toBe('high');
      expect(
        riskOf(clean('edit_file', { summary: { summary: 's', paths: [], diff: bad } })),
        bad,
      ).toBe('high');
    }
  });

  it('a plain newline or tab in a command is not a hidden character', () => {
    expect(
      riskOf(clean('read_file', { summary: { summary: 'a\nb\tc', paths: [], command: 'x\ny' } })),
    ).toBe('low');
  });
});

describe('riskOf: a request that is not a request', () => {
  it.each([
    undefined,
    null,
    42,
    'read_file',
    [],
    {},
    { tool: 42 },
    { tool: 'read_file' },
    { tool: 'read_file', summary: null },
    { tool: 'read_file', summary: 'x', canRemember: true, hazards: 0, nonAscii: 0 },
  ])('%j is high and never throws', (bad) => {
    expect(riskOf(bad as never)).toBe('high');
  });

  it('never throws on a getter that throws or a cyclic value (a missing flag counts as raised)', () => {
    const evil = {
      get tool(): string {
        throw new Error('boom');
      },
    };
    expect(riskOf(evil as never)).toBe('high');
    const cyc: Record<string, unknown> = { tool: 'read_file' };
    cyc.summary = cyc;
    // no flags at all: read_file is low, and a missing flag raises it one step
    expect(riskOf(cyc as never)).toBe('medium');
  });
});

describe('riskDetail: why, as words from a closed list', () => {
  it('names each reason once', () => {
    const d = riskDetail(
      clean('read_file', {
        hazards: 1,
        nonAscii: 1,
        canRemember: false,
        summary: { summary: 's', paths: [], previewIncomplete: true },
      }),
    );
    expect(d.level).toBe('medium');
    expect([...d.reasons].sort()).toEqual(['hazards', 'incomplete', 'no_remember', 'non_ascii']);
  });
  it('an unknown tool says so, a malformed request says so', () => {
    expect(riskDetail(clean('frobnicate')).reasons).toContain('unknown_tool');
    expect(riskDetail(null as never)).toEqual({ level: 'high', reasons: ['unreadable'] });
  });
  it('is frozen-safe: the caller cannot change the next answer', () => {
    const a = riskDetail(clean('read_file'));
    (a.reasons as string[]).push('hazards');
    expect(riskDetail(clean('read_file')).reasons).toEqual([]);
  });
});

describe('risk is a word and a shape, never only colour', () => {
  it('has three different words (keys) and three different shapes', () => {
    const levels: RiskLevel[] = ['low', 'medium', 'high'];
    expect(new Set(levels.map(riskKey)).size).toBe(3);
    expect(new Set(levels.map(riskShape)).size).toBe(3);
    expect(levels.map(riskShape)).toEqual(['circle', 'triangle', 'square']);
    expect(levels.map(riskKey)).toEqual([
      'coding.risk.low',
      'coding.risk.medium',
      'coding.risk.high',
    ]);
    expect(RISK_LABEL_KEY).toBe('coding.risk.label');
  });
  it('anything that is not a level reads as high', () => {
    for (const bad of ['', 'LOW', 'constructor', '__proto__', undefined, null, 3])
      expect(riskKey(bad as never), String(bad)).toBe('coding.risk.high');
    expect(riskShape('x' as never)).toBe('square');
  });
});
