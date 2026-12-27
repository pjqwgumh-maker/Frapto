// SPDX-License-Identifier: Apache-2.0
//
// `alwaysAsk`: a tool that no mode, rule, remembered approval or trust can auto-approve (the MCP and media tools
// use it). Only a deny (a rule, a protected path, a call that does not line up) is stronger. Every mode, every
// tool kind and every way of saying "yes" in advance is pinned here.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentState, Decision, PathVerdict, PlannedCall, Tool, ToolKind } from '../types.js';
import { APPROVAL_MODES, PermissionEngine, type ApprovalMode, type AuditEntry } from './engine.js';
import { emptyRules, parseRules, type RuleSet } from './rules.js';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-alwaysask-')));
const ROOT = join(TMP, 'proj');
mkdirSync(ROOT);
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const REASON = 'external tool: always asks';
const NAME = 'mcp__fs__read';

const toolOf = (
  name: string,
  kind: ToolKind,
  alwaysAsk: unknown,
  trust: 'local' | 'external' = 'external',
): Tool =>
  ({
    name,
    description: '',
    parameters: {},
    kind,
    trust,
    ...(alwaysAsk !== undefined ? { alwaysAsk } : {}),
    parse: (a: unknown) => a,
    describe: () => Promise.resolve({ summary: '', paths: [] }),
    run: () => Promise.resolve({ content: '' }),
  }) as unknown as Tool;

type OkVerdict = Extract<PathVerdict, { ok: true }>;
const okV = (real: string, o: Partial<OkVerdict> = {}): OkVerdict => ({
  ok: true,
  input: real,
  abs: real,
  real,
  inside: real === ROOT || real.startsWith(`${ROOT}/`),
  flags: [],
  ...o,
});

let seq = 0;
function planned(
  tool: Tool,
  o: { verdicts?: PathVerdict[]; command?: string; incomplete?: boolean } = {},
): PlannedCall {
  const verdicts = o.verdicts ?? (tool.kind === 'exec' ? [okV(ROOT)] : []);
  return {
    call: { id: `ak-${++seq}`, name: tool.name, argsJson: '{}' },
    tool,
    args: o.command !== undefined ? { command: o.command } : {},
    summary: {
      summary: 's',
      paths: verdicts.map((v) => (v.ok ? v.input : 'p')),
      ...(o.command !== undefined ? { command: o.command } : {}),
      ...(o.incomplete === true ? { previewIncomplete: true } : {}),
    },
    verdicts,
  };
}

const rulesOf = (toml: string, source: 'user' | 'project' = 'user'): RuleSet => {
  const r = parseRules(toml, source);
  expect(r.problems).toEqual([]);
  return r.rules;
};
const allowAll = (tool: string): string => `[[allow]]\ntool = "${tool}"\nmatch = ["*"]\n`;
const denyAll = (tool: string): string => `[[deny]]\ntool = "${tool}"\nmatch = ["*"]\n`;

const clean: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
const taintedState: AgentState = { ...clean, tainted: true };

function engineOf(
  mode: ApprovalMode,
  o: { user?: RuleSet; project?: RuleSet; audit?: (e: AuditEntry) => void } = {},
): PermissionEngine {
  return new PermissionEngine({
    mode,
    user: o.user ?? emptyRules(),
    project: o.project ?? emptyRules(),
    root: ROOT,
    ...(o.audit !== undefined ? { audit: o.audit } : {}),
  });
}

const asked: Decision = { kind: 'ask', reason: REASON, canRemember: false };
const KINDS: ToolKind[] = ['read', 'write', 'exec', 'network'];

describe('alwaysAsk', () => {
  it('full-auto still asks, for every tool kind', () => {
    for (const kind of KINDS) {
      const e = engineOf('full-auto');
      expect(e.decide(planned(toolOf(NAME, kind, true), kindArgs(kind)), clean), kind).toEqual(
        asked,
      );
    }
  });

  it('auto-edit and suggest ask, for every tool kind', () => {
    for (const mode of ['auto-edit', 'suggest'] as const) {
      for (const kind of KINDS) {
        const e = engineOf(mode);
        expect(
          e.decide(planned(toolOf(NAME, kind, true), kindArgs(kind)), clean),
          `${mode}/${kind}`,
        ).toEqual(asked);
      }
    }
  });

  it('a tool that is not alwaysAsk keeps its old decision (the flag is what changes it)', () => {
    const e = engineOf('full-auto');
    expect(e.decide(planned(toolOf(NAME, 'read', undefined)), clean)).toEqual({ kind: 'allow' });
    expect(e.decide(planned(toolOf(NAME, 'read', false)), clean)).toEqual({ kind: 'allow' });
    const w = engineOf('suggest');
    expect(w.decide(planned(toolOf(NAME, 'write', undefined), kindArgs('write')), clean).kind).toBe(
      'ask',
    );
    // and the same call with the flag differs in the reason and cannot be remembered
    const plain = w.decide(planned(toolOf(NAME, 'write', false), kindArgs('write')), clean);
    expect(plain).toMatchObject({ kind: 'ask', canRemember: true });
  });

  it('only the boolean true counts: "yes", 1, "true", {} are not alwaysAsk', () => {
    const e = engineOf('full-auto');
    for (const v of ['yes', 1, 'true', {}, [], null]) {
      expect(e.decide(planned(toolOf(NAME, 'read', v)), clean), String(v)).toEqual({
        kind: 'allow',
      });
    }
  });

  it('an allow rule for an mcp tool does nothing (user and project, in every mode)', () => {
    for (const mode of APPROVAL_MODES) {
      for (const source of ['user', 'project'] as const) {
        const set = rulesOf(allowAll(NAME), source);
        const e = engineOf(mode, source === 'user' ? { user: set } : { project: set });
        const d = e.decide(planned(toolOf(NAME, 'read', true)), clean);
        expect(d, `${mode}/${source}`).toEqual(asked);
      }
    }
  });

  it('an allow rule for the command of an exec alwaysAsk tool does nothing', () => {
    const e = engineOf('full-auto', {
      user: rulesOf('[[allow]]\ntool = "run_command"\nmatch = ["ls"]\n'),
    });
    const d = e.decide(planned(toolOf('run_command', 'exec', true), { command: 'ls' }), clean);
    expect(d).toEqual(asked);
  });

  it('a trusted project allow rule does nothing', () => {
    const e = engineOf('full-auto', { project: rulesOf(allowAll(NAME), 'project') });
    expect(e.decide(planned(toolOf(NAME, 'write', true), kindArgs('write')), clean)).toEqual(asked);
  });

  it('a remembered approval does nothing and "always" is not offered', () => {
    for (const mode of APPROVAL_MODES) {
      const e = engineOf(mode);
      const t = toolOf(NAME, 'write', true);
      const first = planned(t, kindArgs('write'));
      const d = e.decide(first, clean);
      expect(d).toEqual(asked);
      expect(d.kind === 'ask' && d.canRemember).toBe(false);
      e.remember(first); // the loop would not call this; even if it does, nothing is stored
      const second = planned(t, kindArgs('write'));
      expect(e.decide(second, clean), mode).toEqual(asked);
    }
  });

  it('remember() of an alwaysAsk call stores nothing for the same tool without the flag either', () => {
    const e = engineOf('suggest');
    const first = planned(toolOf(NAME, 'write', true), kindArgs('write'));
    e.decide(first, clean);
    e.remember(first);
    // the same path and tool name, but a tool that is not alwaysAsk, is still an ordinary ask
    const plain = planned(toolOf(NAME, 'write', false), kindArgs('write'));
    expect(e.decide(plain, clean)).toMatchObject({ kind: 'ask', canRemember: true });
  });

  it('a deny rule still denies (user and project, every kind)', () => {
    for (const source of ['user', 'project'] as const) {
      const set = rulesOf(denyAll(NAME), source);
      for (const kind of ['read', 'write', 'network'] as const) {
        const e = engineOf('full-auto', source === 'user' ? { user: set } : { project: set });
        const d = e.decide(planned(toolOf(NAME, kind, true), kindArgs(kind)), clean);
        expect(d.kind, `${source}/${kind}`).toBe('deny');
      }
    }
  });

  it('a deny rule beats an allow rule on an alwaysAsk tool', () => {
    const e = engineOf('suggest', { user: rulesOf(allowAll(NAME) + denyAll(NAME)) });
    expect(e.decide(planned(toolOf(NAME, 'read', true)), clean).kind).toBe('deny');
  });

  it('a deny rule for the command of an exec alwaysAsk tool denies', () => {
    const e = engineOf('full-auto', {
      user: rulesOf('[[deny]]\ntool = "run_command"\nmatch = ["rm *"]\n'),
    });
    const d = e.decide(planned(toolOf('run_command', 'exec', true), { command: 'rm x' }), clean);
    expect(d.kind).toBe('deny');
  });

  it('a deny rule for another tool does not deny it', () => {
    const e = engineOf('full-auto', { user: rulesOf(denyAll('mcp__other__read')) });
    expect(e.decide(planned(toolOf(NAME, 'read', true)), clean)).toEqual(asked);
  });

  it('a protected path or a call that does not line up still denies', () => {
    const e = engineOf('full-auto');
    const protectedV: PathVerdict = { ok: false, reason: 'protected', message: 'x' } as PathVerdict;
    const t = toolOf(NAME, 'write', true);
    expect(e.decide(planned(t, { verdicts: [protectedV] }), clean).kind).toBe('deny');
    const bad = planned(t, { verdicts: [okV(join(ROOT, 'a'))] });
    bad.summary.paths = [];
    expect(e.decide(bad, clean).kind).toBe('deny');
  });

  it('an unknown tool kind is still a deny', () => {
    const e = engineOf('full-auto');
    const t = toolOf(NAME, 'weird' as ToolKind, true);
    expect(e.decide(planned(t), clean).kind).toBe('deny');
  });

  it('taint does not change the answer; neither does an incomplete preview or a path flag', () => {
    const e = engineOf('full-auto');
    const t = toolOf(NAME, 'write', true);
    expect(e.decide(planned(t, kindArgs('write')), taintedState)).toEqual(asked);
    expect(e.decide(planned(t, { ...kindArgs('write'), incomplete: true }), clean)).toEqual(asked);
    const outside = okV(join(TMP, 'elsewhere'), { inside: false, flags: ['outside_workspace'] });
    expect(e.decide(planned(t, { verdicts: [outside] }), clean)).toEqual(asked);
    // a missing state is the most cautious one and still the same ask
    expect(e.decide(planned(t, kindArgs('write')), undefined as unknown as AgentState)).toEqual(
      asked,
    );
  });

  it('a local-trust alwaysAsk tool asks too (the flag, not the trust, decides)', () => {
    const e = engineOf('full-auto');
    expect(e.decide(planned(toolOf('generate_image', 'network', true, 'local')), clean)).toEqual(
      asked,
    );
  });

  it('the audit says ask with the fixed cause, for the mode in force', () => {
    const seen: AuditEntry[] = [];
    const e = engineOf('full-auto', { audit: (x) => seen.push(x) });
    e.decide(planned(toolOf(NAME, 'read', true)), clean);
    e.setMode('suggest');
    e.decide(planned(toolOf(NAME, 'read', true)), taintedState);
    expect(seen).toEqual([
      { tool: NAME, decision: 'ask', cause: REASON, mode: 'full-auto', tainted: false },
      { tool: NAME, decision: 'ask', cause: REASON, mode: 'suggest', tainted: true },
    ]);
  });

  it('the reason is fixed text: nothing of the arguments, the command or the path is in it', () => {
    const e = engineOf('full-auto');
    const d = e.decide(
      planned(toolOf('run_command', 'exec', true), { command: 'echo SECRET-CANARY-42' }),
      clean,
    );
    expect(d).toEqual(asked);
  });

  it('a command remembered for an ordinary tool does not lift an alwaysAsk tool with the same command', () => {
    const e = engineOf('suggest');
    const ordinary = toolOf('run_command', 'exec', undefined);
    const first = planned(ordinary, { command: 'touch seeded-file' });
    const d = e.decide(first, clean);
    expect(d).toMatchObject({ kind: 'ask', canRemember: true });
    e.remember(first);
    // the seeding really worked: the same command is now allowed for the ordinary tool
    expect(e.decide(planned(ordinary, { command: 'touch seeded-file' }), clean)).toEqual({
      kind: 'allow',
    });
    // but not for the alwaysAsk tool
    const ext = toolOf('mcp__x__run', 'exec', true);
    expect(e.decide(planned(ext, { command: 'touch seeded-file' }), clean)).toEqual(asked);
  });

  it('a path remembered for an ordinary tool does not lift an alwaysAsk tool with the same path', () => {
    const e = engineOf('suggest');
    const path = join(ROOT, 'seeded.txt');
    const ordinary = toolOf('write_file', 'write', undefined);
    const first = planned(ordinary, { verdicts: [okV(path)] });
    expect(e.decide(first, clean)).toMatchObject({ kind: 'ask', canRemember: true });
    e.remember(first);
    expect(e.decide(planned(ordinary, { verdicts: [okV(path)] }), clean)).toEqual({
      kind: 'allow',
    });
    const ext = toolOf('mcp__x__write', 'write', true);
    expect(e.decide(planned(ext, { verdicts: [okV(path)] }), clean)).toEqual(asked);
  });
});

function kindArgs(kind: ToolKind): { verdicts?: PathVerdict[]; command?: string } {
  if (kind === 'exec') return { command: 'ls' };
  if (kind === 'write') return { verdicts: [okV(join(ROOT, 'a.txt'))] };
  return {};
}
