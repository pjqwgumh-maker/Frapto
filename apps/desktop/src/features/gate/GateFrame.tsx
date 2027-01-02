// SPDX-License-Identifier: Apache-2.0
import { CordTerminalIcon } from '@frapto/ui';
import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PrefControls } from '../../app/shell/Theme';
import { Cord } from '../../ui/Cord';

type CordState = ComponentProps<typeof Cord>['state'];

/**
 * The page when the chat cannot be shown: one sheet of the ledger with one entry on it. The cord in the
 * margin is the state of the line (cut, running, unbroken) with its word beside it; the plug and the words on
 * the right say the same in sentences. No card, no centred column: everything starts at the same left edge.
 *
 * Focus: a gate often replaces the screen the person was using (the key they pressed is gone). When nothing
 * has focus, the title takes it, so the keyboard does not start over from the top of the window; when
 * something else has it (a preference key), it is left alone. The same is asked again when the title changes
 * (one gate turning into the next: "missing" into "starting"), and a key that has just been disabled counts
 * as nothing having focus: the key that was pressed is still there on the page, but it cannot be used.
 */
export function GateFrame(p: {
  cord: CordState;
  /** The word for the state, already translated. It is always on screen beside the line. */
  word: string;
  title: string;
  children: ReactNode;
  actions?: ReactNode;
  /** More of the same entry below the actions (a list the actions lead into). */
  after?: ReactNode;
}) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body || active.matches(':disabled'))
      heading.current?.focus();
  }, [p.title]);
  return (
    <main className="fd-gate" id="main">
      <div className="fd-gate__sheet">
        <header className="fd-gate__head">
          <span className="fd-gate__name">{t('app.name')}</span>
          <PrefControls expanded />
        </header>
        <section className="fd-gate__entry" aria-labelledby="fd-gate-title">
          <div className="fd-gate__margin">
            <Cord state={p.cord} label={p.word} />
          </div>
          <div className="fd-gate__col">
            <h1 className="fd-gate__title" id="fd-gate-title" ref={heading} tabIndex={-1}>
              <CordTerminalIcon size={24} className="fd-gate__plug" />
              <span>{p.title}</span>
            </h1>
            <div className="fd-gate__body">{p.children}</div>
            {p.actions && <div className="fd-gate__actions">{p.actions}</div>}
            {p.after}
          </div>
        </section>
      </div>
    </main>
  );
}
