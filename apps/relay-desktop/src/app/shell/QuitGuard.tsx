// SPDX-License-Identifier: Apache-2.0
import { Button, Dialog } from '@frapto/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { configDraftIsDirty, useConfigDraft } from '../../features/config/configStore';
import { providerDraftIsDirty, useProviderDraft } from '../../features/providers/providerStore';
import { useHeldRoute } from '../../features/routes/editorStore';
import { isTauri } from '../connection/tauriSource';
import { tauriBridge, type DesktopBridge } from './desktopBridge';

/**
 * True while the user holds work that is not saved: a route draft (or one in a
 * conflict), settings text that differs from the saved file, or a provider form
 * with edits. Read from the
 * stores that sit above the connection gate, so it stays true while the gate
 * swaps the screen for a notice.
 */
export function useUnsavedWork(): boolean {
  const heldRoute = useHeldRoute();
  const [cfg] = useConfigDraft();
  const [prov] = useProviderDraft();
  return heldRoute !== null || configDraftIsDirty(cfg) || providerDraftIsDirty(prov);
}

function isReloadKey(e: KeyboardEvent): boolean {
  if (e.key === 'F5') return true;
  return (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'r';
}

type Ask = 'quit' | 'reload' | null;

const REPORT_RETRIES = 5;
const REPORT_RETRY_MS = 1000;

/**
 * The window-close / reload leave guard (no `beforeunload`, which the brief
 * forbids). Closing the window only hides it (Rust), so drafts survive; what
 * loses them is "Quit" (tray, Cmd+Q) and a reload. Quit: Rust always asks via an
 * event and the page answers `quit_ack(unsaved)`; Rust quits only on a clean
 * answer. Reload: the reload keys are
 * held back and confirmed here. A reload from the webview's own context menu
 * is not covered (UNVERIFIED which platforms offer one).
 */
export function QuitGuardView({ unsaved, bridge }: { unsaved: boolean; bridge: DesktopBridge }) {
  const { t } = useTranslation();
  const [ask, setAsk] = useState<Ask>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(unsaved);
  latest.current = unsaved;

  // A failed report is retried: Rust keeps the last value it heard, and a stale "clean"
  // is the dangerous one. (Rust still asks the page on every quit, so this is the
  // fallback for a page that goes silent.)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    const send = (left: number) => {
      bridge.reportUnsaved(unsaved).catch(() => {
        if (!gone && left > 0) timer = setTimeout(() => send(left - 1), REPORT_RETRY_MS);
      });
    };
    send(REPORT_RETRIES);
    return () => {
      gone = true;
      if (timer) clearTimeout(timer);
    };
  }, [bridge, unsaved]);

  useEffect(() => {
    let off: (() => void) | undefined;
    let gone = false;
    void bridge
      .onQuitRequested(() => {
        // Always answer. Rust quits on a clean answer and stays on an unsaved one.
        void bridge.ackQuit(latest.current).catch(() => undefined);
        if (latest.current) setAsk('quit');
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
      onClose={() => {
        setAsk(null);
        setFailed(false);
      }}
    >
      <div className="exit-dialog">
        <p className="exit-dialog__note">
          {t(quitting ? 'shell.exit.quitBody' : 'shell.exit.reloadBody')}
        </p>
        {failed ? (
          <p className="exit-dialog__note" role="alert">
            {t('shell.exit.failed')}
          </p>
        ) : null}
        <div className="exit-dialog__actions">
          <Button
            variant="primary"
            onClick={() => {
              setAsk(null);
              setFailed(false);
            }}
          >
            {t('shell.exit.stay')}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              if (quitting) {
                // Stay in the dialog if the shell could not quit: say so.
                void bridge
                  .quit()
                  .then(() => setAsk(null))
                  .catch(() => setFailed(true));
              } else {
                setAsk(null);
                bridge.reload();
              }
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
