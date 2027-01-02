// SPDX-License-Identifier: Apache-2.0
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_TRANSCRIPT_ITEMS, MAX_TRANSCRIPT_ITEM_CHARS } from '@frapto/app-server-protocol';
import { explainTool, sanitizeShown } from '../../coding/explain';
import type { TranscriptView } from '../../coding/reducer';
import './sessions.css';

const WHO = {
  user: 'coding.past.user',
  assistant: 'coding.past.assistant',
  tool: 'coding.past.tool',
  summary: 'coding.past.summary',
} as const satisfies Record<TranscriptView['kind'], string>;

/** Characters of one entry shown before "show the rest"; the whole of it (at most 4,000) is one press away. */
const FIRST_SHOWN = 1_200;
/** A hidden character becomes up to 12 visible ones. */
const WHOLE_CAP = MAX_TRANSCRIPT_ITEM_CHARS * 13;

function Item(p: { item: TranscriptView }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const { item } = p;
  const kind: TranscriptView['kind'] = Object.hasOwn(WHO, item.kind) ? item.kind : 'summary';
  const whole = sanitizeShown(item.text, WHOLE_CAP);
  const long = whole.text.length > FIRST_SHOWN;
  const shown = all || !long ? whole.text : sanitizeShown(item.text, FIRST_SHOWN).text;
  const toolName = kind === 'tool' ? explainTool(item.tool ?? '') : undefined;
  return (
    <li
      className="fd-past__item"
      data-kind={kind}
      data-failed={item.isError === true ? 'true' : undefined}
    >
      <p className="fd-past__who">
        <span>{t(WHO[kind])}</span>
        {toolName && <span className="fd-past__sub">{t(toolName.nameKey)}</span>}
        {item.isError === true && <span className="fd-past__sub">{t('coding.past.error')}</span>}
      </p>
      <div className="fd-past__body">
        <p className="fd-past__text">{shown}</p>
        {long && (
          <button
            type="button"
            className="fd-past__toggle"
            onClick={() => setAll((v) => !v)}
            aria-expanded={all}
          >
            {all
              ? t('coding.past.less')
              : t('coding.past.more', { n: whole.text.length - FIRST_SHOWN })}
          </button>
        )}
      </div>
    </li>
  );
}

/**
 * The record of a conversation that was opened again (`session.resume` transcript: the newest 100 entries, each cut
 * at 4,000 characters by the reducer). Everything is text: a tool's output, a web address, a tag and a reversing
 * character are drawn as the letters they are (a hidden one as a visible code). The model's words keep the operator
 * ink; a tool's output is the only thing in the mono face. Names of tools come from the closed list, not from the
 * record.
 */
export function PastExchanges(p: { items: readonly TranscriptView[] }) {
  const { t } = useTranslation();
  const items = p.items.slice(0, MAX_TRANSCRIPT_ITEMS);
  const title = useId();
  return (
    <section className="fd-past" aria-labelledby={title}>
      <h2 className="fd-past__title" id={title}>
        {t('coding.past.title')}
      </h2>
      <p className="fd-past__note">{t('coding.past.note')}</p>
      {items.length === 0 ? (
        <p className="fd-past__empty">{t('coding.past.empty')}</p>
      ) : (
        <ul className="fd-past__list">
          {items.map((item, i) => (
            <Item key={i} item={item} />
          ))}
        </ul>
      )}
    </section>
  );
}
