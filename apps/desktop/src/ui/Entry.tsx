// SPDX-License-Identifier: Apache-2.0
import { useId, type ReactNode } from 'react';

/**
 * One line of the ledger. The margin column holds the speaker's word, the time and (for an answer) the cord;
 * the text runs in a single column to its right. The person and the answer start at the same left edge:
 * nothing here depends on `role` except the ink of the body.
 *
 * `children` is what was written (the person's text, or the model's, which is the only text in Operator ink).
 * `foot` is for what the app states about it: the stamp, a note that the answer was cut. It sits outside the
 * body so it never takes the model's ink.
 * `speaker` and `time` are already translated and formatted by the caller (this folder has no i18n of its own).
 */
export function Entry(p: {
  role: 'user' | 'answer';
  speaker: string;
  time: string;
  cord?: ReactNode;
  foot?: ReactNode;
  children: ReactNode;
}) {
  const speakerId = useId();
  return (
    <article className="fd-entry" data-role={p.role} aria-labelledby={speakerId}>
      <div className="fd-entry__margin">
        <span className="fd-entry__speaker" id={speakerId}>
          {p.speaker}
        </span>
        <span className="fd-entry__time fr-mono">{p.time}</span>
        {p.cord}
      </div>
      <div className="fd-entry__col">
        <div className="fd-entry__body">{p.children}</div>
        {p.foot}
      </div>
    </article>
  );
}
