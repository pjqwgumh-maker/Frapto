// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, type Schemas } from '@frapto/api-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';
import {
  configDraftIsDirty,
  useConfigDraft,
  type ConfigBase,
  type ConfigDraft,
} from './configStore';
import { hasCredentialLiterals } from './literals';
import { joinLike, merge3, splitLines } from './lines';
import { mergeConfig } from './mergeConfig';
import { lineForPath } from './locate';
import {
  configToJsonText,
  jsonToProposal,
  tomlToJsonText,
  tomlToProposal,
  type EditorMode,
  type ProposalResult,
} from './tomlCheck';

export type { EditorMode };

type Problem = Schemas['Problem'];
type Change = Schemas['Change'];

export interface Verdict {
  valid: boolean;
  problems: Problem[];
  warnings: Problem[];
}

/** Where the text stopped parsing. The reason is the parser's short one, never a piece of the text. */
export interface Syntax {
  line?: number;
  column?: number;
  message: string;
}

export interface ProblemLine {
  line: number;
  severity: 'error' | 'warning';
}

const DEBOUNCE_MS = 400;

/** The relay shows its own secrets as this marker. It must never go back in a write. */
const MARKER = /\(redacted:[^)]*\)/;
export const hasRedactionMarker = (text: string): boolean => MARKER.test(text);

/** Key order does not matter when asking whether two configs are the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Is the file's text what `mine` says? For JSON, the same data in any order. */
function sameAsFile(mode: EditorMode, mine: string, file: string): boolean {
  if (mode === 'toml') return file === mine;
  const f = tomlToProposal(file);
  const m = jsonToProposal(mine);
  return f.ok && m.ok && canonical(f.config) === canonical(m.config);
}

/** My JSON edits laid onto the server's file, by data; not ok when the same value was changed on both sides. */
function mergeJson(baseToml: string, mineJson: string, theirsToml: string) {
  const b = tomlToProposal(baseToml);
  const m = jsonToProposal(mineJson);
  const t = tomlToProposal(theirsToml);
  if (!b.ok || !m.ok || !t.ok) return { ok: false as const };
  return mergeConfig(b.config, m.config, t.config);
}

type Check =
  | {
      for: string;
      mode: EditorMode;
      base: string;
      kind: 'answered';
      verdict: Verdict;
      changes: Change[];
    }
  | { for: string; mode: EditorMode; base: string; kind: 'syntax'; syntax: Syntax }
  | { for: string; mode: EditorMode; base: string; kind: 'marker' }
  | { for: string; mode: EditorMode; base: string; kind: 'failed' };

const toSyntax = (r: Extract<ProposalResult, { ok: false }>): Syntax => ({
  message: r.message,
  ...(r.line !== undefined ? { line: r.line } : {}),
  ...(r.column !== undefined ? { column: r.column } : {}),
});

/**
 * Edits the relay's config file as text. The text is read as exact bytes
 * (comments and all) with the ETag it was read at; that version stays pinned
 * while there are edits, so a save made from a stale screen is refused (412)
 * and handed to the user instead of overwriting the other side.
 */
export function useConfigEditor() {
  const { client } = useConnection();
  const qc = useQueryClient();
  const [st, setSt] = useConfigDraft();
  const base = st.base;

  const patch = useCallback(
    (p: Partial<ConfigDraft> | ((d: ConfigDraft) => Partial<ConfigDraft>)) =>
      setSt((d) => ({ ...d, ...(typeof p === 'function' ? p(d) : p) })),
    [setSt],
  );

  // The file as the relay sees it (valid, problems, ETag). It also says when the file changed behind us.
  const disk = useQuery({
    queryKey: qk.config,
    queryFn: ({ signal }) =>
      client ? client.getConfig({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });

  const [loadFailed, setLoadFailed] = useState(false);
  const loading = useRef(false);
  const load = useCallback(async () => {
    if (!client || loading.current) return;
    loading.current = true;
    try {
      const r = await client.getConfigToml();
      setLoadFailed(false);
      setSt((d) => {
        const next: ConfigBase = { text: r.text, etag: r.etag, hasLiterals: r.hasLiterals };
        if (d.mode === 'json' && d.json) {
          // Keep the JSON being edited; only the file it is compared against moves.
          // The file this JSON was just saved as reads back as the same data: it is not "unsaved".
          const disk = tomlToProposal(r.text);
          const mine = jsonToProposal(d.json.text);
          if (disk.ok && mine.ok && canonical(disk.config) === canonical(mine.config)) {
            return { ...d, base: next, json: { ...d.json, origin: d.json.text } };
          }
          const c = tomlToJsonText(r.text);
          if (c.ok && d.json.text === d.json.seed && d.json.seed === d.json.origin) {
            // Saved and not touched since: the relay wrote the file again from data (it may add zero
            // values the JSON did not have). What it holds now is the baseline, text and all.
            return { ...d, base: next, json: { text: c.text, origin: c.text, seed: c.text } };
          }
          return { ...d, base: next, json: { ...d.json, origin: c.ok ? c.text : null } };
        }
        return { ...d, base: next, toml: d.toml === r.text ? null : d.toml };
      });
    } catch {
      setLoadFailed(true);
    } finally {
      loading.current = false;
    }
  }, [client, setSt]);

  useEffect(() => {
    if (base === null) void load();
  }, [base, load]);

  const mode = st.mode;
  const tomlText = st.toml ?? base?.text ?? '';
  const text = mode === 'json' && st.json ? st.json.text : tomlText;
  const dirty = configDraftIsDirty(st);
  const jsonEdited = mode === 'json' && st.json !== null && st.json.text !== st.json.seed;

  // The file moved on while this screen was showing it.
  const diskEtag = disk.data?.etag;
  useEffect(() => {
    if (base && !dirty && st.status === 'idle' && diskEtag && diskEtag !== base.etag) void load();
  }, [base, dirty, st.status, diskEtag, load]);
  const serverMoved = base !== null && dirty && !!diskEtag && diskEtag !== base.etag;

  // ----- checks (server-side validate and diff), after 400 ms of silence -----
  const [check, setCheck] = useState<Check | null>(null);
  const baseEtag = base?.etag;
  const ready = base !== null;
  useEffect(() => {
    if (!client || !ready) return;
    const ctl = new AbortController();
    let live = true;
    const key = { for: text, mode, base: baseEtag ?? '' } as const;
    const timer = setTimeout(() => {
      void (async () => {
        const p = mode === 'toml' ? tomlToProposal(text) : jsonToProposal(text);
        if (!p.ok) {
          if (live) setCheck({ ...key, kind: 'syntax', syntax: toSyntax(p) });
          return;
        }
        if (hasRedactionMarker(text)) {
          if (live) setCheck({ ...key, kind: 'marker' });
          return;
        }
        try {
          const proposal = { config: p.config };
          const [v, d] = await Promise.all([
            client.validateConfig(proposal, { signal: ctl.signal }),
            client.diffConfig(proposal, { signal: ctl.signal }),
          ]);
          if (!live) return;
          setCheck({
            ...key,
            kind: 'answered',
            verdict: { valid: v.valid, problems: v.problems ?? [], warnings: v.warnings ?? [] },
            changes: d.changes ?? [],
          });
        } catch {
          if (live) setCheck({ ...key, kind: 'failed' });
        }
      })();
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
      ctl.abort();
    };
  }, [client, ready, text, mode, baseEtag]);

  // A check speaks only for the text, format and file version it was made for.
  const fresh =
    check !== null && check.for === text && check.mode === mode && check.base === (baseEtag ?? '');
  const checking = ready && !fresh;
  const answered = fresh && check?.kind === 'answered' ? check : null;
  const verdict: Verdict | null = answered?.verdict ?? null;
  const changes: Change[] | null = answered?.changes ?? null;
  const syntax: Syntax | null = fresh && check?.kind === 'syntax' ? check.syntax : null;
  const hasMarker = useMemo(() => ready && hasRedactionMarker(text), [ready, text]);
  const checkFailed = fresh && check?.kind === 'failed';

  const busy = st.status === 'saving' || st.resolving;
  const canSave =
    ready &&
    fresh &&
    answered !== null &&
    answered.verdict.valid &&
    !hasMarker &&
    dirty &&
    !busy &&
    st.status !== 'conflict';

  // Lines to mark in the editor: what the server said about positions, and the syntax error.
  const problemLines = useMemo<ProblemLine[]>(() => {
    const out: ProblemLine[] = [];
    const add = (path: string | undefined, severity: ProblemLine['severity']) => {
      const line = path ? lineForPath(text, mode, path) : undefined;
      if (line !== undefined && !out.some((o) => o.line === line && o.severity === severity)) {
        out.push({ line, severity });
      }
    };
    if (syntax?.line !== undefined) out.push({ line: syntax.line, severity: 'error' });
    for (const p of st.refused) add(p.path, 'error');
    for (const p of verdict?.problems ?? []) add(p.path, 'error');
    for (const p of verdict?.warnings ?? []) add(p.path, 'warning');
    return out.sort((a, b) => a.line - b.line);
  }, [text, mode, syntax, st.refused, verdict]);

  // ----- editing -----
  const clearOutcome = (d: ConfigDraft): Partial<ConfigDraft> =>
    d.status === 'saving' || d.status === 'conflict'
      ? {}
      : { status: 'idle', error: null, refused: [], unknownOutcome: false };

  const setText = useCallback(
    (t: string) =>
      patch((d) => {
        if (d.status === 'saving' || d.resolving || d.status === 'conflict') return {};
        if (d.mode === 'json' && d.json)
          return { json: { ...d.json, text: t }, ...clearOutcome(d) };
        // Typed back to the saved file: nothing is left of the proposal either.
        const same = d.base !== null && t === d.base.text;
        return { toml: same ? null : t, ...(same ? { source: null } : {}), ...clearOutcome(d) };
      }),
    [patch],
  );

  const setMode = useCallback(
    (m: EditorMode): { ok: true } | { ok: false; syntax: Syntax } => {
      if (m === st.mode) return { ok: true };
      if (m === 'toml') {
        // JSON is never turned back into TOML: its edits end here, the TOML text stays as it was.
        patch({ mode: 'toml', json: null });
        return { ok: true };
      }
      const conv = tomlToJsonText(tomlText);
      if (!conv.ok) return { ok: false, syntax: toSyntax(conv) };
      const origin = base ? tomlToJsonText(base.text) : null;
      patch({
        mode: 'json',
        json: { text: conv.text, seed: conv.text, origin: origin?.ok ? origin.text : null },
      });
      return { ok: true };
    },
    [st.mode, tomlText, base, patch],
  );

  const revert = useCallback(() => {
    patch((d) => {
      const o = d.base ? tomlToJsonText(d.base.text) : null;
      return {
        toml: null,
        source: null,
        json: d.mode === 'json' && o?.ok ? { text: o.text, seed: o.text, origin: o.text } : d.json,
        status: 'idle',
        resolving: false,
        conflict: null,
        refused: [],
        error: null,
        unknownOutcome: false,
      };
    });
  }, [patch]);

  // ----- saving -----
  const latest = useRef({ st, text, mode, base });
  latest.current = { st, text, mode, base };
  const inflight = useRef<Promise<'saved' | 'conflict' | 'invalid' | 'error'> | null>(null);

  const afterSave = useCallback(
    (etag: string, sent: string, sentMode: EditorMode) => {
      void qc.invalidateQueries({ queryKey: qk.config });
      void qc.invalidateQueries({ queryKey: qk.routes });
      void qc.invalidateQueries({ queryKey: qk.providers });
      void qc.invalidateQueries({ queryKey: qk.health });
      const reset = {
        source: null,
        status: 'idle' as const,
        conflict: null,
        refused: [] as Problem[],
        error: null,
        unknownOutcome: false,
      };
      if (sentMode === 'toml') {
        patch({ ...reset, base: { text: sent, etag, hasLiterals: false }, toml: null });
      } else {
        // The relay re-encoded the file: what is on disk now has to be read again.
        patch((d) => ({
          ...reset,
          base: null,
          toml: null,
          json: d.json ? { ...d.json, origin: d.json.text, seed: d.json.text } : d.json,
        }));
      }
    },
    [qc, patch],
  );

  const toConflict = useCallback(async (): Promise<'conflict' | 'error'> => {
    if (!client) return 'error';
    try {
      const r = await client.getConfigToml();
      patch({ status: 'conflict', conflict: { text: r.text, etag: r.etag } });
      void qc.invalidateQueries({ queryKey: qk.config });
      return 'conflict';
    } catch {
      // The relay did refuse; only the look at its version failed. Keep the draft and say so.
      patch({ status: 'error', unknownOutcome: true });
      return 'error';
    }
  }, [client, qc, patch]);

  const save = useCallback((): Promise<'saved' | 'conflict' | 'invalid' | 'error'> => {
    if (inflight.current) return inflight.current;
    const { text: sent, mode: sentMode, base: b } = latest.current;
    if (!client || !b) return Promise.resolve('error');
    const p = sentMode === 'toml' ? tomlToProposal(sent) : jsonToProposal(sent);
    if (!p.ok || hasRedactionMarker(sent)) return Promise.resolve('invalid');
    patch({ status: 'saving', error: null, refused: [], unknownOutcome: false });
    const run = (async (): Promise<'saved' | 'conflict' | 'invalid' | 'error'> => {
      try {
        const r =
          sentMode === 'toml'
            ? await client.putConfigToml(b.etag, sent)
            : await client.putConfig(b.etag, p.config);
        afterSave(r.etag, sent, sentMode);
        return 'saved';
      } catch (e) {
        if (e instanceof AdminApiError) {
          if (e.status === 412) return toConflict();
          if (e.status === 422) {
            patch({ status: 'error', refused: e.problems, error: e });
            return 'invalid';
          }
          if (e.status !== 504) {
            patch({ status: 'error', error: e });
            return 'error';
          }
        }
        // The answer was lost (504, network): the write may have landed. Look before saying anything.
        try {
          const now = await client.getConfigToml();
          if (sameAsFile(sentMode, sent, now.text)) {
            afterSave(now.etag, now.text, sentMode);
            return 'saved';
          }
          if (now.etag !== b.etag) return toConflict();
        } catch {
          // Could not look either.
        }
        patch({
          status: 'error',
          unknownOutcome: true,
          error: e instanceof AdminApiError ? e : null,
        });
        return 'error';
      }
    })().finally(() => {
      inflight.current = null;
    });
    inflight.current = run;
    return run;
  }, [client, patch, afterSave, toConflict]);

  // ----- the 412 flow -----
  const conflictView = useMemo(() => {
    if (!st.conflict || !base) return null;
    let theirs = st.conflict.text;
    let canMerge = true;
    if (mode === 'json') {
      const c = tomlToJsonText(st.conflict.text);
      theirs = c.ok ? c.text : st.conflict.text;
      canMerge = mergeJson(base.text, text, st.conflict.text).ok;
    } else {
      canMerge = merge3(splitLines(base.text), splitLines(text), splitLines(st.conflict.text)).ok;
    }
    return { mine: text, theirs, canMerge, mode };
  }, [st.conflict, base, mode, text]);

  const resolveKeepMine = useCallback(async (): Promise<void> => {
    const { base: b, text: mine, mode: m } = latest.current;
    if (!client || !b) return;
    patch({ resolving: true });
    try {
      const theirs = await client.getConfigToml();
      const next: ConfigBase = {
        text: theirs.text,
        etag: theirs.etag,
        hasLiterals: theirs.hasLiterals,
      };
      if (m === 'toml') {
        // My edits laid onto the newest file; when the same lines were changed on both sides, my text stands.
        const merged = merge3(splitLines(b.text), splitLines(mine), splitLines(theirs.text));
        const out = merged.ok
          ? joinLike(merged.lines, theirs.text, theirs.text.endsWith('\n') || mine.endsWith('\n'))
          : mine;
        patch({
          base: next,
          toml: out === theirs.text ? null : out,
          status: 'idle',
          conflict: null,
          refused: [],
          error: null,
          unknownOutcome: false,
        });
      } else {
        const o = tomlToJsonText(theirs.text);
        // My JSON edits laid onto the server's file as data; where both sides changed the same value, my JSON stands.
        const merged = mergeJson(b.text, mine, theirs.text);
        patch((d) => ({
          base: next,
          json: d.json
            ? {
                ...d.json,
                text: merged.ok ? configToJsonText(merged.value) : d.json.text,
                origin: o.ok ? o.text : null,
              }
            : d.json,
          status: 'idle',
          conflict: null,
          refused: [],
          error: null,
          unknownOutcome: false,
        }));
      }
      void qc.invalidateQueries({ queryKey: qk.config });
    } catch {
      patch({ status: 'error', unknownOutcome: true, conflict: null });
    } finally {
      patch({ resolving: false });
    }
  }, [client, qc, patch]);

  /**
   * Looks at the file again. With nothing unsaved that is just reading it; with a draft it
   * never re-pins quietly: a file that moved becomes the conflict, a file that already
   * holds the draft means the save did land.
   */
  const reload = useCallback(async (): Promise<void> => {
    setLoadFailed(false);
    const { base: b, text: mine, mode: m, st: cur } = latest.current;
    if (!client || !b || !configDraftIsDirty(cur)) return load();
    try {
      const r = await client.getConfigToml();
      if (sameAsFile(m, mine, r.text)) return afterSave(r.etag, r.text, m);
      if (r.etag === b.etag) {
        patch({ status: 'idle', error: null, unknownOutcome: false });
        return;
      }
      patch({
        status: 'conflict',
        conflict: { text: r.text, etag: r.etag },
        unknownOutcome: false,
        error: null,
      });
    } catch {
      // Still cannot look: the banner stays as it was.
    }
  }, [client, load, afterSave, patch]);

  const resolveTakeTheirs = useCallback((): void => {
    const c = latest.current.st.conflict;
    if (!c) return;
    const o = tomlToJsonText(c.text);
    patch((d) => ({
      base: { text: c.text, etag: c.etag, hasLiterals: false },
      toml: null,
      source: null,
      json: d.mode === 'json' && o.ok ? { text: o.text, seed: o.text, origin: o.text } : d.json,
      mode: d.mode === 'json' && !o.ok ? 'toml' : d.mode,
      status: 'idle',
      conflict: null,
      refused: [],
      error: null,
      unknownOutcome: false,
    }));
    void qc.invalidateQueries({ queryKey: qk.config });
  }, [qc, patch]);

  // The relay's header says so when the browser may read it; the text says so regardless.
  const baseText = base?.text;
  const hasLiterals = useMemo(
    () => base !== null && (base.hasLiterals || hasCredentialLiterals(baseText ?? '')),
    [base, baseText],
  );

  const file = disk.data && base && disk.data.etag === base.etag ? disk.data : null;

  return {
    ready,
    loadFailed,
    reload,
    mode,
    setMode,
    text,
    setText,
    etag: base?.etag ?? '',
    dirty,
    jsonEdited,
    /** Saving as JSON writes the file again from data: TOML comments and key order are lost. */
    losesComments: mode === 'json',
    hasLiterals,
    serverMoved,
    /** The file on disk as the relay reads it (null while it is a different version from the one shown). */
    file: file ? { valid: file.valid, problems: file.problems, warnings: file.warnings } : null,
    verdict,
    changes,
    syntax,
    hasMarker,
    checking,
    fresh,
    checkFailed,
    canSave,
    problemLines,
    /** Set while the draft is a proposal the assistant made (until it is saved or discarded). */
    source: st.source,
    status: st.status,
    resolving: st.resolving,
    saving: st.status === 'saving',
    error: st.error,
    refused: st.refused,
    unknownOutcome: st.unknownOutcome,
    conflict: conflictView,
    save,
    revert,
    resolveKeepMine,
    resolveTakeTheirs,
  };
}
