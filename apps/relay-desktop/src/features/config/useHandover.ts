// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useConnection } from '../../app/connection/useConnectionState';
import {
  configDraftIsBusy,
  configDraftIsDirty,
  proposeDraft,
  useConfigDraft,
  type ConfigBase,
  type ConfigDraft,
} from './configStore';
import { planHandover, type HandoverPlan } from './handover';
import type { EditorMode } from './tomlCheck';

/** Why a proposal did not become a draft. A fixed code: the screen words it, nothing is quoted. */
export type HandoverCode =
  | 'offline'
  | 'busy'
  | 'read_failed'
  | 'rejected'
  | 'current_unreadable'
  | 'cannot_merge'
  | 'no_change';

/** What the draft holds now that would be thrown away, in the format the editor shows it. */
export interface Replacing {
  mode: EditorMode;
  /** The saved file in that format. */
  saved: string;
  /** The text in the editor. */
  draft: string;
}

export type HandoverPhase =
  | { kind: 'idle' }
  | { kind: 'reading' }
  | { kind: 'confirm'; plan: HandoverPlan; file: ConfigBase; replacing: Replacing | null }
  | { kind: 'error'; code: HandoverCode };

function replacingOf(d: ConfigDraft): Replacing | null {
  if (!configDraftIsDirty(d)) return null;
  if (d.mode === 'json' && d.json) {
    return { mode: 'json', saved: d.json.origin ?? '', draft: d.json.text };
  }
  return { mode: 'toml', saved: d.base?.text ?? '', draft: d.toml ?? '' };
}

/**
 * Hands a proposal the assistant made to the config editor, as a draft and nothing more. It reads
 * the saved config (a GET), lays the proposal over it, and puts the result in the editor's draft;
 * saving stays the editor's own diff and If-Match save. It asks first when the draft holds unsaved
 * edits (they would be replaced) or when a key would go to another address. It has no write call.
 * `onPlaced` runs after the draft is in (a narrow window closes the assistant panel then).
 */
export function useHandover(o: { onPlaced?: () => void } = {}) {
  const { client } = useConnection();
  const [st, setSt] = useConfigDraft();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<HandoverPhase>({ kind: 'idle' });
  const phaseRef = useRef<HandoverPhase>(phase);
  const gen = useRef(0);
  const latest = useRef(st);
  latest.current = st;
  const onPlaced = useRef(o.onPlaced);
  onPlaced.current = o.onPlaced;

  const to = useCallback((p: HandoverPhase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);
  const fail = useCallback((code: HandoverCode) => to({ kind: 'error', code }), [to]);

  useEffect(
    () => () => {
      gen.current++;
    },
    [],
  );

  // A read that was started on another connection (the token rotated, another relay was chosen)
  // must not put its file into the draft: drop it and leave the wait.
  const seenClient = useRef(client);
  useEffect(() => {
    if (seenClient.current === client) return;
    seenClient.current = client;
    gen.current++;
    if (phaseRef.current.kind === 'reading') to({ kind: 'idle' });
  }, [client, to]);

  const place = useCallback(
    (file: ConfigBase, plan: HandoverPlan) => {
      if (configDraftIsBusy(latest.current)) return fail('busy');
      setSt((d) => proposeDraft(d, file, plan));
      to({ kind: 'idle' });
      void navigate('/settings');
      onPlaced.current?.();
    },
    [setSt, navigate, to, fail],
  );

  const start = useCallback(
    (proposal: string): void => {
      if (phaseRef.current.kind === 'reading' || phaseRef.current.kind === 'confirm') return;
      if (!client) return fail('offline');
      if (configDraftIsBusy(latest.current)) return fail('busy');
      const mine = ++gen.current;
      to({ kind: 'reading' });
      void (async () => {
        let file: ConfigBase;
        try {
          const r = await client.getConfigToml();
          file = { text: r.text, etag: r.etag, hasLiterals: r.hasLiterals };
        } catch {
          if (gen.current === mine) fail('read_failed');
          return;
        }
        if (gen.current !== mine) return;
        // The draft may have changed while the file was being read.
        if (configDraftIsBusy(latest.current)) return fail('busy');
        const plan = planHandover(file.text, proposal);
        if (!plan.ok) return fail(plan.reason);
        const replacing = replacingOf(latest.current);
        if (replacing === null && plan.flags.length === 0) place(file, plan);
        else to({ kind: 'confirm', plan, file, replacing });
      })();
    },
    [client, to, fail, place],
  );

  const confirm = useCallback((): void => {
    const p = phaseRef.current;
    if (p.kind !== 'confirm') return;
    place(p.file, p.plan);
  }, [place]);

  const cancel = useCallback((): void => {
    gen.current++;
    to({ kind: 'idle' });
  }, [to]);

  return { phase, start, confirm, cancel };
}
