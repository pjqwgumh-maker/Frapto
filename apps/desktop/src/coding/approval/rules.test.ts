// SPDX-License-Identifier: Apache-2.0
// canOfferAlways (plan D11): "always" is offered only when the action can be shown whole and remembered.
import { describe, expect, it } from 'vitest';
import { canOfferAlways } from './rules';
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
