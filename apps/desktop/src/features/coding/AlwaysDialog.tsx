// SPDX-License-Identifier: Apache-2.0
import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useArm, useKeys, type SlipClock } from '../../ui/guard';

/**
 * The confirmation before "allow every time in this conversation" (plan D11). It says exactly what will be remembered: this one
 * command or these files, the same text to the character, for this conversation only, kept in memory and not stored by the
 * Desktop. Nothing is sent before "Allow only this one" is pressed, and that key is a heavy one like Allow: it waits a moment
 * after the dialog appears, answers only to the pointer or a whole Space press (never Enter), and ignores a key that repeats.
 * The focus starts on Cancel; Esc and Cancel close it and answer nothing.
 */
export function AlwaysDialog(p: {
  kind: 'command' | 'file';
  /** The exact text that would be remembered (already cleaned), one line per item. */
  what: readonly string[];
  onYes: () => void;
  onNo: () => void;
  clock: SlipClock;
  armMs: number;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const bodyId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const { armed, armedRef } = useArm(p.clock, p.armMs, true);
  const keys = useKeys(armedRef, p.clock, 'never');
  const done = useRef(false);
  useEffect(() => cancel.current?.focus(), []);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      p.onNo();
    }
  };
  return (
    <div
      className="fd-slip__always"
      role="dialog"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onKeyDown={onKey}
    >
      <p className="fd-slip__always-title" id={titleId}>
        {t('coding.approval.always_title')}
      </p>
      <div id={bodyId}>
        <p className="fd-slip__always-k">
          {t(
            p.kind === 'command'
              ? 'coding.approval.always_what_command'
              : 'coding.approval.always_what_file',
          )}
        </p>
        <ul className="fd-slip__always-what">
          {p.what.map((w, i) => (
            <li key={i}>
              <code className="fr-mono">{w}</code>
            </li>
          ))}
        </ul>
        <p>
          {t(
            p.kind === 'command'
              ? 'coding.approval.always_confirm_command'
              : 'coding.approval.always_confirm_file',
          )}
        </p>
        <p>{t('coding.approval.always_exact')}</p>
        <p>{t('coding.approval.always_where')}</p>
      </div>
      <div className="fd-slip__actions">
        <button
          ref={cancel}
          type="button"
          className="fd-slip__btn"
          data-act="reject"
          onClick={p.onNo}
        >
          {t('coding.approval.always_no')}
        </button>
        <button
          type="button"
          className="fd-slip__btn"
          data-act="approve"
          aria-disabled={armed ? undefined : true}
          onKeyDown={keys.onKeyDown}
          onKeyUp={keys.onKeyUp}
          onBlur={keys.onBlur}
          onClick={(e) => {
            if (!keys.take(e) || !armedRef.current || done.current) return;
            done.current = true;
            p.onYes();
          }}
        >
          {t('coding.approval.always_yes')}
        </button>
      </div>
    </div>
  );
}
