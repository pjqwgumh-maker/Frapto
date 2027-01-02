// SPDX-License-Identifier: Apache-2.0
// canOfferAlways (plan D11): "always" is offered only when the action can be shown whole and remembered.
import { describe, expect, it } from 'vitest';
import { canOfferAlways } from './rules';
import { MAX_SHOWN_CHARS, MAX_SHOWN_PATHS } from '../explain';
import { req } from './testkit';

describe('canOfferAlways', () => {
  it('is true for a plain, whole, rememberable action', () => {
    expect(canOfferAlways(req())).toBe(true);
    expect(canOfferAlways(req({ tool: 'run_command' }))).toBe(true);
  });
  it.each([
    ['canRemember false', { canRemember: false }],
    ['canRemember missing', { canRemember: undefined }],
    ['canRemember not a boolean', { canRemember: 'true' }],
    ['hazards', { hazards: 1 }],
    ['hazards not a number', { hazards: '0' }],
    ['hazards missing', { hazards: undefined }],
    ['nonAscii', { nonAscii: 3 }],
    ['nonAscii not a number', { nonAscii: null }],
    ['mcp tool', { tool: 'mcp__srv__do' }],
    ['tool not a string', { tool: 42 }],
    ['preview incomplete', { summary: { summary: 's', paths: [], previewIncomplete: true } }],
    ['summary missing', { summary: undefined }],
  ])('is false for %s', (_n, over) => {
    expect(canOfferAlways(req(over))).toBe(false);
  });
  it('is false for a value that is not a request at all', () => {
    expect(canOfferAlways(undefined as never)).toBe(false);
    expect(canOfferAlways(null as never)).toBe(false);
    expect(canOfferAlways('x' as never)).toBe(false);
  });
  it('previewIncomplete must be exactly absent or false', () => {
    expect(canOfferAlways(req({ summary: { summary: 's', paths: [] } }))).toBe(true);
    expect(
      canOfferAlways(req({ summary: { summary: 's', paths: [], previewIncomplete: 'no' } })),
    ).toBe(false);
  });
});

describe('canOfferAlways: what the Desktop itself did not show in full (D11, fifth condition)', () => {
  const run = (command: string, over: Record<string, unknown> = {}) =>
    req({
      tool: 'run_command',
      summary: { summary: 's', paths: [], command, previewIncomplete: false },
      ...over,
    });
  it('a command longer than the display cap is not offered, exactly at the cap it is', () => {
    expect(canOfferAlways(run('x'.repeat(MAX_SHOWN_CHARS)))).toBe(true);
    expect(canOfferAlways(run('x'.repeat(MAX_SHOWN_CHARS + 1)))).toBe(false);
    expect(canOfferAlways(run('x'.repeat(5000)))).toBe(false);
  });
  it('a model description longer than the display cap is not offered', () => {
    const s = (summary: string) => ({ summary, paths: ['a'], previewIncomplete: false });
    expect(canOfferAlways(req({ summary: s('y'.repeat(MAX_SHOWN_CHARS)) }))).toBe(true);
    expect(canOfferAlways(req({ summary: s('y'.repeat(MAX_SHOWN_CHARS + 1)) }))).toBe(false);
  });
  it('more paths than are shown is not offered, exactly at the number shown it is', () => {
    const paths = (n: number) => Array.from({ length: n }, (_v, i) => `f${i}.ts`);
    const s = (n: number) => ({ summary: 's', paths: paths(n), previewIncomplete: false });
    expect(canOfferAlways(req({ summary: s(MAX_SHOWN_PATHS) }))).toBe(true);
    expect(canOfferAlways(req({ summary: s(MAX_SHOWN_PATHS + 1) }))).toBe(false);
  });
  it('a path longer than the display cap is not offered', () => {
    const s = { summary: 's', paths: ['p'.repeat(MAX_SHOWN_CHARS + 1)], previewIncomplete: false };
    expect(canOfferAlways(req({ summary: s }))).toBe(false);
  });
  it('hidden characters the Desktop finds are not offered even if the server counted none', () => {
    expect(canOfferAlways(run('echo \u202e hi', { hazards: 0, nonAscii: 0 }))).toBe(false);
    expect(
      canOfferAlways(
        req({ summary: { summary: 's', paths: ['a\u200b.ts'], previewIncomplete: false } }),
      ),
    ).toBe(false);
    expect(
      canOfferAlways(
        req({ summary: { summary: 'do\u2800it', paths: [], previewIncomplete: false } }),
      ),
    ).toBe(false);
  });
  it('a tool that is not one of the nine is not offered even if the server says it can be remembered', () => {
    expect(canOfferAlways(req({ tool: 'Bash' }))).toBe(false);
    expect(canOfferAlways(req({ tool: '' }))).toBe(false);
    expect(canOfferAlways(req({ tool: 'write_file ' }))).toBe(false);
  });
});
