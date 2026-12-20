// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { health, key } from './testkit';
import { worstProviderState } from './useHealth';

describe('worstProviderState', () => {
  it('is unknown when there is nothing to judge', () => {
    expect(worstProviderState(health({ providers: [] }))).toBe('unknown');
  });
  it('is ok when everything is ok', () => {
    const h = health({
      providers: [
        { id: 'p', type: 't', category: 'chat', status: 'ok', keys: [key('k', 'k', 'ok')] },
      ],
    });
    expect(worstProviderState(h)).toBe('ok');
  });
  it('ranks an invalid key above a cooling one and a down provider above both', () => {
    const p = (status: 'ok' | 'down', s: 'cooling' | 'invalid') => ({
      id: 'p',
      type: 't',
      category: 'chat',
      status,
      keys: [key('k', 'k', s)],
    });
    expect(worstProviderState(health({ providers: [p('ok', 'cooling')] }))).toBe('cooling');
    expect(worstProviderState(health({ providers: [p('ok', 'invalid')] }))).toBe('invalid');
    expect(worstProviderState(health({ providers: [p('down', 'cooling')] }))).toBe('down');
  });
});
