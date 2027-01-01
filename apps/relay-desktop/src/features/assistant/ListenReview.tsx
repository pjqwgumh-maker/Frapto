// SPDX-License-Identifier: Apache-2.0
import { Button, ListenLine } from '@frapto/ui';
import { useId, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import type { ContextPack } from './context/pack';
import type { ChatMessage } from './useAssistant';

/**
 * Every message of the request, each in its own part: the fixed instructions, the earlier messages
 * and this one. The text is the request's own (`messages` is what `confirm` sends), so what is read
 * here is what leaves, byte for byte. Only the new message starts open; the rest is one key press away.
 */
function FullText(p: { id: string; messages: readonly ChatMessage[]; label: string }) {
  const { t, i18n } = useTranslation();
  const num = new Intl.NumberFormat(i18n.language);
  const last = p.messages.length - 1;
  return (
    <div id={p.id} className="as-fulllist" role="group" aria-label={p.label}>
      {p.messages.map((m, i) => {
        const kind = i === last ? 'last' : m.role === 'system' ? 'system' : m.role;
        return (
          <details key={i} className="as-part" open={i === last}>
            <summary className="as-part__head">
              <span className="as-part__name">{t(`assistant.review.part.${kind}`)}</span>
              <span className="as-part__size">
                {t('assistant.review.chars', {
                  count: m.content.length,
                  n: num.format(m.content.length),
                })}
              </span>
            </summary>
            <pre className="as-full" data-role={m.role} tabIndex={0}>
              {m.content}
            </pre>
          </details>
        );
      })}
    </div>
  );
}

/**
 * The line monitor. It counts what would leave, says how many values were hidden, and offers the
 * whole text. Nothing has been sent while this is on screen.
 */
export function ListenReview(p: {
  pack: ContextPack;
  question: string;
  history: number;
  messages: readonly ChatMessage[];
  route: string;
  changed: boolean;
  onSend(): void;
  onCancel(): void;
  reviewRef: Ref<HTMLDivElement>;
}) {
  const { t, i18n } = useTranslation();
  const [full, setFull] = useState(false);
  const title = useId();
  const fullId = useId();
  const s = p.pack.summary;
  const num = new Intl.NumberFormat(i18n.language);
  const items = [
    ...s.sections.map((sec) => ({
      label: i18n.exists(`assistant.review.section.${sec.id}`)
        ? t(`assistant.review.section.${sec.id}`)
        : sec.id,
      value: t('assistant.review.lines', { count: sec.lines }),
    })),
    { label: t('assistant.review.redacted'), value: num.format(s.redactions) },
    {
      label: t('assistant.review.tokens'),
      value: t('assistant.review.tokensValue', { n: num.format(s.approxTokens) }),
    },
    ...(p.history > 0
      ? [{ label: t('assistant.review.history'), value: num.format(p.history) }]
      : []),
  ];
  return (
    <div className="as-review" role="group" aria-labelledby={title} tabIndex={-1} ref={p.reviewRef}>
      <h3 id={title} className="as-review__title">
        {t('assistant.review.title')}
      </h3>
      {p.changed && (
        <p className="as-review__changed" role="status">
          {t('assistant.review.changed')}
        </p>
      )}
      <p className="as-note">{t('assistant.review.lead', { route: p.route })}</p>
      <p className="as-review__q">
        <span className="as-review__qlabel">{t('assistant.review.question')}</span>
        <span className="as-review__qtext">{p.question}</span>
      </p>
      <ListenLine label={t('assistant.review.breakdown')} items={items} />
      {s.truncated && <p className="as-note">{t('assistant.review.truncated')}</p>}
      <p className="as-note">{t('assistant.review.instructions')}</p>
      <div className="as-review__actions">
        <Button
          variant="secondary"
          aria-expanded={full}
          aria-controls={full ? fullId : undefined}
          onClick={() => setFull((v) => !v)}
        >
          {full ? t('assistant.review.hideFull') : t('assistant.review.showFull')}
        </Button>
        <Button variant="primary" onClick={p.onSend}>
          {t('assistant.review.send')}
        </Button>
        <Button variant="quiet" onClick={p.onCancel}>
          {t('assistant.review.cancel')}
        </Button>
      </div>
      {full && <FullText id={fullId} messages={p.messages} label={t('assistant.review.full')} />}
    </div>
  );
}
