// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { COMMANDS, parseSlash, planCommand, type PlanContext } from './commands.ts';

const ctx = (over: Partial<PlanContext> = {}): PlanContext => ({
  busy: false,
  mode: 'suggest',
  route: 'frapto/auto',
  ...over,
});
const plan = (line: string, c: Partial<PlanContext> = {}) => {
  const p = parseSlash(line);
  if (p === undefined) throw new Error('not a command');
  return planCommand(p, ctx(c));
};

describe('parseSlash', () => {
  it('parses a command and its arguments', () => {
    expect(parseSlash('/help')).toEqual({ cmd: 'help', args: [] });
    expect(parseSlash('/approval  full-auto   confirm ')).toEqual({
      cmd: 'approval',
      args: ['full-auto', 'confirm'],
    });
    expect(parseSlash('/UNDO')).toEqual({ cmd: 'undo', args: [] });
  });

  it('a prompt that merely starts with a slash is not a command', () => {
    for (const line of [
      'hello',
      '/',
      '//x',
      '/etc/hosts is odd',
      '/usr/bin/env how',
      ' /help',
      '/1',
      '/a_b',
    ]) {
      expect(parseSlash(line)).toBeUndefined();
    }
  });

  it('is not confused by line breaks inside the arguments', () => {
    expect(parseSlash('/route\nfoo')).toEqual({ cmd: 'route', args: ['foo'] });
  });
});

describe('planCommand', () => {
  it('maps commands and aliases', () => {
    expect(plan('/help')).toEqual({ do: 'help' });
    expect(plan('/quit')).toEqual({ do: 'exit' });
    expect(plan('/exit')).toEqual({ do: 'exit' });
    expect(plan('/clear')).toEqual({ do: 'new' });
    expect(plan('/new')).toEqual({ do: 'new' });
    expect(plan('/undo')).toEqual({ do: 'undo' });
    expect(plan('/trust')).toEqual({ do: 'trust' });
    expect(plan('/status')).toEqual({ do: 'status' });
    expect(plan('/resume')).toEqual({ do: 'resume' });
  });

  it('/approval full-auto asks for confirm and only /approval full-auto confirm switches', () => {
    expect(plan('/approval full-auto')).toMatchObject({
      do: 'notice',
      key: 'tui.cmd.full_auto_confirm',
    });
    expect(plan('/approval full-auto confirm')).toEqual({ do: 'approval', mode: 'full-auto' });
    expect(plan('/mode auto-edit')).toEqual({ do: 'approval', mode: 'auto-edit' });
    expect(plan('/approval suggest confirm')).toMatchObject({ key: 'tui.cmd.approval_usage' });
    expect(plan('/approval yolo')).toMatchObject({ key: 'tui.cmd.approval_usage' });
    expect(plan('/approval full-auto please')).toMatchObject({ key: 'tui.cmd.approval_usage' });
    expect(plan('/approval')).toMatchObject({
      key: 'tui.cmd.approval_current',
      params: { mode: 'suggest' },
    });
  });

  it('/route validates the name', () => {
    expect(plan('/route frapto/code')).toEqual({ do: 'route', route: 'frapto/code' });
    expect(plan('/route')).toMatchObject({ key: 'tui.cmd.route_current' });
    expect(plan('/route a b')).toMatchObject({ key: 'tui.cmd.route_usage' });
    expect(plan(`/route ${'x'.repeat(101)}`)).toMatchObject({ key: 'tui.cmd.route_usage' });
    expect(plan('/route a\u0007b')).toMatchObject({ key: 'tui.cmd.route_usage' });
  });

  it('commands that change the session are refused while a turn runs', () => {
    for (const line of [
      '/new',
      '/undo',
      '/trust',
      '/resume',
      '/approval auto-edit',
      '/route x/y',
    ]) {
      expect(plan(line, { busy: true })).toMatchObject({ do: 'notice', key: 'tui.cmd.busy' });
    }
    expect(plan('/help', { busy: true })).toEqual({ do: 'help' });
    expect(plan('/exit', { busy: true })).toEqual({ do: 'exit' });
    expect(plan('/status', { busy: true })).toEqual({ do: 'status' });
  });

  it('an unknown command is a notice, not a crash, and the name is bounded', () => {
    expect(plan('/frobnicate')).toMatchObject({
      do: 'notice',
      key: 'tui.cmd.unknown',
      params: { name: 'frobnicate' },
    });
    const long = plan(`/${'a'.repeat(30)}`);
    expect(long).toMatchObject({ key: 'tui.cmd.unknown' });
    expect(
      String((long as { params?: { name?: string } }).params?.name ?? '').length,
    ).toBeLessThanOrEqual(24);
  });
});

describe('/compact', () => {
  it('/compact parses an optional focus and caps it', () => {
    expect(plan('/compact')).toEqual({ do: 'compact' });
    expect(plan('/compact keep the failing test names')).toEqual({
      do: 'compact',
      focus: 'keep the failing test names',
    });
    // whitespace between words is one space; the line is one line
    expect(plan('/compact   a    b ')).toEqual({ do: 'compact', focus: 'a b' });
    const long = plan(`/compact ${'word '.repeat(300)}`);
    expect(long).toMatchObject({ do: 'compact', cut: true });
    if (long.do !== 'compact') throw new Error('not a compact plan');
    expect(long.focus?.length).toBeLessThanOrEqual(500);
    expect(long.focus).toMatch(/^word word/);
    // exactly 500 is not cut
    const exact = plan(`/compact ${'x'.repeat(500)}`);
    expect(exact).toEqual({ do: 'compact', focus: 'x'.repeat(500) });
  });

  it('control characters and format characters are removed from the focus', () => {
    const p = plan('/compact keep\u001b[31m this\u0007 \u202e\u200bnow');
    if (p.do !== 'compact') throw new Error('not a compact plan');
    expect(p.focus).toBe('keep[31m this now');
    // a focus that is only such characters is no focus
    expect(plan('/compact \u001b \u0007')).toEqual({ do: 'compact' });
  });

  it('/compact while a turn runs says so and does nothing', () => {
    expect(plan('/compact', { busy: true })).toEqual({
      do: 'notice',
      key: 'tui.cmd.busy',
      tone: 'warn',
    });
    expect(plan('/compact focus', { busy: true }).do).toBe('notice');
  });

  it('is in the help list', () => {
    expect(COMMANDS.map((c) => c.name)).toContain('compact');
  });
});
