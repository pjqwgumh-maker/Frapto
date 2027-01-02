// SPDX-License-Identifier: Apache-2.0
//
// Which conversation is open, and what was being written in each. It lives above the gate, not in the chat
// screen: the gate takes the screen away while the relay is away and puts it back, and the person comes back
// to the same conversation with the same unsent lines. Memory only: nothing here is stored or logged.

import { useCallback, useMemo, useRef, useState } from 'react';

const randomId = (): string => crypto.randomUUID();

export interface ChatNav {
  /** The stored conversation on screen; null when the screen holds a draft. */
  selectedId: string | null;
  /** The id a conversation started now would get. Unused until its first line is sent. */
  draftId: string;
  /** The conversation (or draft) the screen is showing. */
  currentId: string;
  /** The index chose a conversation (or none). */
  select: (id: string | null) => void;
  /** A conversation was stored under `id`: it is the one on screen; a spent draft id is replaced. */
  created: (id: string) => void;
  /** One unsent text per conversation (or draft), for the composer. */
  drafts: { get: (id: string) => string; set: (id: string, text: string) => void };
}

export function useChatNav(newId: () => string = randomId): ChatNav {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draftId, setDraftId] = useState(() => newId());
  const newIdRef = useRef(newId);
  newIdRef.current = newId;
  const book = useRef(new Map<string, string>());
  const draftRef = useRef(draftId);
  draftRef.current = draftId;

  const created = useCallback((id: string) => {
    setSelectedId(id);
    // The draft's id is spent once a conversation exists under it: the next draft is a new one.
    if (id === draftRef.current) setDraftId(newIdRef.current());
  }, []);

  const drafts = useMemo(
    () => ({
      get: (id: string) => book.current.get(id) ?? '',
      set: (id: string, text: string) => {
        if (text === '') book.current.delete(id);
        else book.current.set(id, text);
      },
    }),
    [],
  );

  return {
    selectedId,
    draftId,
    currentId: selectedId ?? draftId,
    select: setSelectedId,
    created,
    drafts,
  };
}
