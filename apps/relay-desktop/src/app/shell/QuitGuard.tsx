// SPDX-License-Identifier: Apache-2.0
import { Button, Dialog } from '@frapto/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { configDraftIsDirty, useConfigDraft } from '../../features/config/configStore';
import { useHeldRoute } from '../../features/routes/editorStore';
import { isTauri } from '../connection/tauriSource';
import { tauriBridge, type DesktopBridge } from './desktopBridge';

/**
 * True while the user holds work that is not saved: a route draft (or one in a
 * conflict) or settings text that differs from the saved file. Read from the
 * stores that sit above the connection gate, so it stays true while the gate
 * swaps the screen for a notice.
 */
export function useUnsavedWork(): boolean {
  const heldRoute = useHeldRoute();
  const [cfg] = useConfigDraft();
  return heldRoute !== null || configDraftIsDirty(cfg);
}

function isReloadKey(e: KeyboardEvent): boolean {
  if (e.key === 'F5') return true;
  return (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'r';
}

type Ask = 'quit' | 'reload' | null;

/**
 * The window-close / reload leave guard (no `beforeunload`, which the brief
 * forbids). Closing the window only hides it (Rust), so drafts survive; what
 * loses them is "Quit" from the tray and a reload. Quit: Rust asks via an event
 * when it knows (`report_unsaved`) that drafts exist. Reload: the reload keys are
 * held back and confirmed here. A reload from the webview's own context menu
 * is not covered (UNVERIFIED which platforms offer one).
 */
export function QuitGuardView({ unsaved, bridge }: { unsaved: boolean; bridge: DesktopBridge }) {
  const { t } = useTranslation();
  const [ask, setAsk] = useState<Ask>(null);
  const latest = useRef(unsaved);
  latest.current = unsaved;

  useEffect(() => {
    void bridge.reportUnsaved(unsaved).catch(() => undefined);
  }, [bridge, unsaved]);

  useEffect(() => {
    let off: (() => void) | undefined;
    let gone = false;
    void bridge
      .onQuitRequested(() => {
        if (latest.current) setAsk('quit');
        else void bridge.quit().catch(() => undefined);
      })
      .then((u) => {
        if (gone) u();
        else off = u;
      })
      .catch(() => undefined);
    return () => {
      gone = true;
      off?.();
    };
  }, [bridge]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!latest.current || !isReloadKey(e)) return;
      e.preventDefault();
      setAsk('reload');
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  const quitting = ask === 'quit';
  return (
    <Dialog
      open={ask !== null}
      title={t(quitting ? 'shell.exit.quitTitle' : 'shell.exit.reloadTitle')}
      closeLabel={t('shell.exit.close')}
      onClose={() => setAsk(null)}
    >
      <div className="exit-dialog">
        <p className="exit-dialog__note">
          {t(quitting ? 'shell.exit.quitBody' : 'shell.exit.reloadBody')}
        </p>
        <div className="exit-dialog__actions">
          <Button variant="primary" onClick={() => setAsk(null)}>
            {t('shell.exit.stay')}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              setAsk(null);
              if (quitting) void bridge.quit().catch(() => undefined);
              else bridge.reload();
            }}
          >
            {t(quitting ? 'shell.exit.quitGo' : 'shell.exit.reloadGo')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Mounted once inside the stores. Does nothing outside Tauri (or without an injected bridge). */
export function QuitGuard({ bridge }: { bridge?: DesktopBridge }) {
  const b = useMemo(() => bridge ?? (isTauri() ? tauriBridge() : null), [bridge]);
  const unsaved = useUnsavedWork();
  return b ? <QuitGuardView unsaved={unsaved} bridge={b} /> : null;
}
