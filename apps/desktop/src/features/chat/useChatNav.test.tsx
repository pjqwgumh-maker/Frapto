// SPDX-License-Identifier: Apache-2.0
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { idOf, ids } from './testkit';
import { useChatNav } from './useChatNav';

describe('useChatNav', () => {
  it('starts on a draft; choosing another conversation keeps the draft id (and its text)', () => {
    const h = renderHook(() => useChatNav(ids(1)));
    const draft = h.result.current.draftId;
    expect(h.result.current.currentId).toBe(draft);
    act(() => h.result.current.drafts.set(draft, 'unsent'));
    act(() => h.result.current.select(idOf(900)));
    expect(h.result.current.currentId).toBe(idOf(900));
    expect(h.result.current.draftId).toBe(draft);
    act(() => h.result.current.select(null));
    expect(h.result.current.currentId).toBe(draft);
    expect(h.result.current.drafts.get(draft)).toBe('unsent');
  });

  it('a conversation created under the draft id spends it: the next draft is a new id', () => {
    const h = renderHook(() => useChatNav(ids(1)));
    const first = h.result.current.draftId;
    act(() => h.result.current.created(first));
    expect(h.result.current.selectedId).toBe(first);
    expect(h.result.current.currentId).toBe(first);
    expect(h.result.current.draftId).not.toBe(first);
  });

  it('keeps one text per conversation and forgets a text that was emptied', () => {
    const h = renderHook(() => useChatNav(ids(1)));
    const d = h.result.current.drafts;
    d.set('a', 'one');
    d.set('b', 'two');
    expect([d.get('a'), d.get('b'), d.get('c')]).toEqual(['one', 'two', '']);
    d.set('a', '');
    expect(d.get('a')).toBe('');
  });
});
