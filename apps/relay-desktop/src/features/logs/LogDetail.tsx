// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, type Schemas } from '@frapto/api-client';
import { Banner, Button, Mono, Tick } from '@frapto/ui';
import { useQuery } from '@tanstack/react-query';
import { type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../../app/connection/useConnectionState';
import { AskAssistant } from '../../app/shell/AskAssistant';
import { formatMs } from '../dashboard/format';
import { tickKind } from '../dashboard/useRecentRequests';
import { AttemptTrace } from './AttemptTrace';
import { classLabel } from './classLabel';
import { formatCost, formatInt, formatStamp } from './format';
import { reasonOf } from './LogRow';
import { logOneKey } from './useLogs';

type RequestLog = Schemas['RequestLog'];

function Fact(p: { label: string; children: React.ReactNode }) {
  return (
    <div className="logs-fact">
      <dt>{p.label}</dt>
      <dd>{p.children}</dd>
    </div>
  );
}

/**
 * One request in full: the result, the facts the relay recorded, and the attempt trace.
 * `known` (the row from the list) is shown at once while the full entry is read. Only
 * metadata exists: no prompt or reply was ever stored, and none is shown.
 */
export function LogDetail(p: {
  id: string;
  known?: RequestLog | undefined;
  onClose(): void;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const { t, i18n } = useTranslation();
  const { client } = useConnection();
  const lang = i18n.language;
  const q = useQuery({
    queryKey: logOneKey(p.id),
    queryFn: ({ signal }) =>
      client ? client.getLog(p.id, { signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
    placeholderData: p.known,
    retry: (n, e) => !(e instanceof AdminApiError && e.status < 500) && n < 2,
  });
  const r = q.data;
  const gone = q.error instanceof AdminApiError && q.error.status === 404;

  const head = (
    <header className="logs-detail__head">
      <h2 className="logs-detail__title" tabIndex={-1} ref={p.headingRef}>
        {t('logs.detail.title')}
      </h2>
      <Button variant="secondary" onClick={p.onClose}>
        {t('logs.detail.close')}
      </Button>
    </header>
  );

  if (!r) {
    return (
      <section className="logs-detail" aria-label={t('logs.detail.title')}>
        {head}
        <p className="logs-detail__id">
          <Mono>{p.id}</Mono>
        </p>
        {q.isError ? (
          <Banner
            tone={gone ? 'info' : 'error'}
            title={gone ? t('logs.detail.gone.title') : t('logs.detail.error.title')}
            actions={
              gone ? undefined : (
                <Button variant="secondary" onClick={() => void q.refetch()}>
                  {t('logs.detail.error.retry')}
                </Button>
              )
            }
          >
            {gone ? t('logs.detail.gone.body') : t('logs.detail.error.body')}
          </Banner>
        ) : (
          <p className="logs-detail__loading">{t('logs.detail.loading')}</p>
        )}
      </section>
    );
  }

  const kind = tickKind(r);
  const reason = kind === 'failed' ? reasonOf(r) : undefined;
  return (
    <section className="logs-detail" aria-label={t('logs.detail.title')} data-kind={kind}>
      {head}
      <p className="logs-detail__id">
        <Mono>{r.id}</Mono>
      </p>
      <p className="logs-detail__result">
        <span aria-hidden="true">
          <Tick kind={kind} label={t(`logs.kind.${kind}`)} />
        </span>
        <strong>
          {kind === 'failed'
            ? t('logs.detail.failedWith', { status: r.status })
            : t(`logs.detail.kind.${kind}`)}
        </strong>
        {kind === 'failed' && <span>{classLabel(t, reason)}</span>}
      </p>
      <dl className="logs-detail__facts">
        <Fact label={t('logs.detail.route')}>
          <Mono>{r.route}</Mono>
        </Fact>
        <Fact label={t('logs.detail.target')}>
          {r.target ? <Mono>{r.target}</Mono> : t('logs.row.none')}
        </Fact>
        <Fact label={t('logs.detail.client')}>
          <Mono>{r.client}</Mono>
        </Fact>
        <Fact label={t('logs.detail.time')}>
          <Mono>{formatStamp(r.received_at, lang)}</Mono>
        </Fact>
        <Fact label={t('logs.detail.latency')}>
          <Mono>{formatMs(r.latency_ms, lang)}</Mono>
        </Fact>
        <Fact label={t('logs.detail.ttft')}>
          {r.ttft_ms > 0 ? <Mono>{formatMs(r.ttft_ms, lang)}</Mono> : t('logs.detail.noTtft')}
        </Fact>
        <Fact label={t('logs.detail.prompt')}>
          <Mono>{formatInt(r.prompt_tokens, lang)}</Mono>
        </Fact>
        <Fact label={t('logs.detail.completion')}>
          <Mono>{formatInt(r.completion_tokens, lang)}</Mono>
        </Fact>
        <Fact label={t('logs.detail.cost')}>
          <Mono>{formatCost(r.cost_usd, lang)}</Mono>
        </Fact>
      </dl>
      {r.usage_estimated && <p className="logs-detail__note">{t('logs.detail.estimated')}</p>}
      {kind !== 'ok' && (
        <p className="logs-detail__ask">
          <AskAssistant
            variant="secondary"
            label={t(
              kind === 'failed' ? 'assistant.entry.log.failed' : 'assistant.entry.log.fallback',
            )}
            question={t(
              kind === 'failed'
                ? 'assistant.entry.log.questionFailed'
                : 'assistant.entry.log.questionFallback',
            )}
            scope={{ kind: 'log', id: r.id }}
          />
        </p>
      )}
      <h3 className="logs-detail__sub">{t('logs.detail.attempts')}</h3>
      <AttemptTrace
        attempts={r.attempts}
        outcome={{ status: r.status, ...(r.class ? { class: r.class } : {}) }}
      />
      <p className="logs-detail__note">{t('logs.detail.metadataOnly')}</p>
    </section>
  );
}
