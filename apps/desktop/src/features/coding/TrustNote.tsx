// SPDX-License-Identifier: Apache-2.0
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ownValue } from '../../chat/safeRead';
import { trustText, type TrustWord } from '../../coding/explain';
import './workspace.css';

/** What the folder's two settings files are doing: the permission settings and the project instructions. */
export interface TrustView {
  permissions: TrustWord;
  instructions: TrustWord;
}

const WORDS: readonly string[] = ['none', 'trusted', 'untrusted'];

function one(v: unknown): TrustWord {
  // a start result has the word itself; a `trust.get` result has it in `state`
  const w = typeof v === 'string' ? v : ownValue(v, 'state');
  return typeof w === 'string' && WORDS.includes(w) ? (w as TrustWord) : 'untrusted';
}

/**
 * The server's report (a `session.start` result `trust`, or a `trust.get` result) as two words. Anything that is
 * not one of the three words reads as "not read", the careful side. The text the server may add (a summary, a
 * preview of the file) is not read here at all: it is not a value of this view, so it cannot reach the screen.
 */
export function readTrust(v: unknown): TrustView {
  return {
    permissions: one(ownValue(v, 'permissions')),
    instructions: one(ownValue(v, 'instructions')),
  };
}

const STATE_KEY = {
  none: 'coding.trust.state.none',
  trusted: 'coding.trust.state.trusted',
  untrusted: 'coding.trust.state.untrusted',
} as const satisfies Record<TrustWord, string>;

/** Filled: being read. Ring: not read. A dash: there is no such file. The word is always beside it. */
const SHAPE = { none: 'dash', trusted: 'solid', untrusted: 'hollow' } as const satisfies Record<
  TrustWord,
  string
>;

function Shape(p: { state: TrustWord }) {
  return (
    <svg
      className="fd-trust__shape"
      data-shape={SHAPE[p.state]}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      {p.state === 'none' ? <path d="M3 8h10" /> : <circle cx="8" cy="8" r="4.5" />}
    </svg>
  );
}

/** The sentence for the pair: a file not read wins over one being read, and that over none. */
function summary(v: TrustView): TrustWord {
  if (v.permissions === 'untrusted' || v.instructions === 'untrusted') return 'untrusted';
  if (v.permissions === 'trusted' || v.instructions === 'trusted') return 'trusted';
  return 'none';
}

/**
 * Whether Frapto is reading this folder's own settings files (phase 4b D8). It only shows: there is no key
 * here and the page has no way to switch reading on (the shell refuses `trust.grant` as well). A folder can
 * carry settings that would widen what the model may do, so a folder that has not been allowed is left unread.
 */
export function TrustNote(p: { trust: TrustView }) {
  const { t } = useTranslation();
  const title = useId();
  const rows: [string, TrustWord][] = [
    [t('coding.trust.permissions'), p.trust.permissions],
    [t('coding.trust.instructions'), p.trust.instructions],
  ];
  return (
    <section className="fd-trust" aria-labelledby={title}>
      <h2 className="fd-trust__title" id={title}>
        {t('coding.trust.title')}
      </h2>
      <dl className="fd-trust__rows">
        {rows.map(([name, state]) => (
          <div className="fd-trust__row" key={name} data-trust={state}>
            <dt>{name}</dt>
            <dd>
              <Shape state={state} />
              <span>{t(STATE_KEY[state])}</span>
            </dd>
          </div>
        ))}
      </dl>
      <p className="fd-trust__sentence">{t(trustText(summary(p.trust)))}</p>
      <p className="fd-trust__readonly">{t('coding.trust.readonly')}</p>
    </section>
  );
}
