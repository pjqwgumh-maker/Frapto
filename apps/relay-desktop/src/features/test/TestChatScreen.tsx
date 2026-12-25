// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, type NetworkError } from '@frapto/api-client';
import { useQuery } from '@tanstack/react-query';
import { Button, EmptyState, Field, Lamp, Mono, controlClass, type LampState } from '@frapto/ui';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { useConnection, useIsStale } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';
import { ReadErrorState } from '../../app/ReadErrorState';
import { AttemptTrace } from '../logs/AttemptTrace';
import { classLabel, isKnownClass } from '../logs/classLabel';
import { sortedAttempts } from '../logs/logFilters';
import { useRouteList } from '../routes/useRoutes';
import { useTestChat, type TestResult } from './useTestChat';
import './test.css';

type Kind = 'served' | 'failed' | 'refused' | 'unknown' | 'auth';

function kindOf(
  r: TestResult | null,
  error: AdminApiError | NetworkError | undefined,
): Kind | null {
  if (error instanceof AdminApiError && error.status === 401) return 'auth';
  if (error) return error instanceof AdminApiError && error.status !== 504 ? 'refused' : 'unknown';
  if (!r) return null;
  if (r.status === 504) return 'unknown';
  if (r.status >= 200 && r.status < 300) return 'served';
  return r.status >= 500 ? 'failed' : 'refused';
}

const lampFor: Record<Kind, LampState> = {
  served: 'ok',
  failed: 'invalid',
  refused: 'invalid',
  unknown: 'unknown',
  auth: 'invalid',
};

/** What to do next, from the first attempt that failed (the one to fix first). */
function hintKey(result: TestResult | null): string {
  if (!result || result.logState !== 'ready' || !result.log) return 'generic';
  const first = sortedAttempts({ attempts: result.log.attempts }).find((a) => a.class);
  if (!first) return result.log.attempts.length === 0 ? 'none' : 'generic';
  switch (first.class) {
    case 'auth':
      return 'auth';
    case 'rate_limited':
    case 'quota_exhausted':
      return 'limit';
    case 'timeout':
    case 'server':
      return 'provider';
    case 'model_not_found':
    case 'bad_request':
    case 'context_length':
      return 'model';
    default:
      return 'generic';
  }
}

function useDefaultChat() {
  const { client } = useConnection();
  // Advice only: without it the first chat route is chosen.
  const config = useQuery({
    queryKey: qk.config,
    queryFn: ({ signal }) =>
      client ? client.getConfig({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
  return config.data?.config?.defaults?.chat;
}

/**
 * Test chat: one message through one route, then the road it took. The reply is plain text
 * (never markup), kept in this component's state and nowhere else. The attempt list is the
 * same single cord the Logs screen draws.
 */
export function TestChatScreen() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const stale = useIsStale();
  const list = useRouteList();
  const defaultChat = useDefaultChat();
  const chat = useTestChat();
  const [picked, setPicked] = useState('');
  const [typed, setTyped] = useState<string | null>(null);

  if (list.isPending) return <p className="test-note">{t('test.loading')}</p>;
  if (!list.data) {
    return (
      <ReadErrorState
        error={list.error}
        title={t('test.error.title')}
        body={t('test.error.body')}
        retryLabel={t('test.error.retry')}
        onRetry={() => void list.refetch()}
      />
    );
  }
  const routes = list.data.routes.filter((r) => (r.category ?? 'chat') === 'chat');
  if (routes.length === 0) {
    return (
      <EmptyState
        title={t('test.empty.title')}
        body={t('test.empty.body')}
        action={
          <Button variant="primary" onClick={() => navigate('/routes')}>
            {t('routes.edit.create')}
          </Button>
        }
      />
    );
  }

  const names = routes.map((r) => r.name);
  const route = names.includes(picked)
    ? picked
    : defaultChat && names.includes(defaultChat)
      ? defaultChat
      : (names[0] as string);
  const text = typed ?? t('test.defaultMessage');
  const blocked = stale || text.trim() === '';

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (blocked || chat.busy) return;
    void chat.send(route, text);
  };

  const { result, error } = chat;
  const kind = kindOf(result, error);
  const failedWith =
    result?.failure ??
    (error instanceof AdminApiError ? { type: error.type, message: error.message } : undefined);

  return (
    <div className="test" data-testid="test-screen">
      <p className="test-intro">{t('test.intro')}</p>
      <form className="test-form" onSubmit={submit} noValidate>
        <Field label={t('test.route')} hint={t('test.routeHint')}>
          {(id, aria) => (
            <select
              id={id}
              className={controlClass}
              {...aria}
              value={route}
              onChange={(e) => setPicked(e.target.value)}
            >
              {names.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label={t('test.message')} hint={t('test.messageHint')}>
          {(id, aria) => (
            <textarea
              id={id}
              className={controlClass}
              {...aria}
              rows={3}
              maxLength={4000}
              spellCheck={false}
              autoComplete="off"
              value={text}
              onChange={(e) => setTyped(e.target.value)}
            />
          )}
        </Field>
        <div className="test-form__actions">
          <Button type="submit" variant="primary" disabled={blocked} busy={chat.busy}>
            {t('test.send')}
          </Button>
          {stale && <span className="test-form__offline">{t('test.offline')}</span>}
        </div>
      </form>

      <section className="test-result" aria-label={t('test.result')} data-kind={kind ?? 'idle'}>
        <p className="test-outcome" role="status">
          {chat.busy ? (
            <span className="test-outcome__busy">{t('test.sending')}</span>
          ) : kind ? (
            <>
              <Lamp
                state={lampFor[kind]}
                label={t(`test.${kind === 'served' ? 'served' : kind}.title`)}
              />
              {result && (
                <Mono className="test-outcome__status">
                  {t('test.status', { status: result.status })}
                </Mono>
              )}
            </>
          ) : null}
        </p>

        {!kind && !chat.busy && <p className="test-note">{t('test.result.idle')}</p>}

        {kind === 'served' && result && (
          <>
            <ServedLine result={result} />
            <h3 className="test-sub">{t('test.reply')}</h3>
            {result.content ? (
              <p className="test-reply">{result.content}</p>
            ) : (
              <p className="test-note">{t('test.reply.empty')}</p>
            )}
          </>
        )}

        {(kind === 'failed' || kind === 'refused') && (
          <>
            <p className="test-outcome__line">
              {kind === 'failed' ? t('test.failed.body') : t('test.refused.hint')}
            </p>
            {failedWith && <ServerText type={failedWith.type} message={failedWith.message} />}
            {kind === 'failed' && (
              <p className="test-hint">{t(`test.hint.${hintKey(result ?? null)}`)}</p>
            )}
          </>
        )}

        {kind === 'auth' && <p className="test-outcome__line">{t('test.auth.hint')}</p>}

        {kind === 'unknown' && (
          <>
            <p className="test-outcome__line">{t('test.unknown.body')}</p>
            <Link className="test-link" to="/logs">
              {t('test.unknown.logs')}
            </Link>
          </>
        )}

        {result && result.status !== 504 && result.requestId && (
          <section className="test-trace" aria-labelledby="test-trace-title">
            <h3 className="test-sub" id="test-trace-title">
              {t('test.trace.title')}
            </h3>
            {result.logState === 'loading' && (
              <p className="test-note">{t('test.trace.loading')}</p>
            )}
            {result.logState === 'unreadable' && (
              <p className="test-note">{t('test.trace.unreadable', { id: result.requestId })}</p>
            )}
            {result.logState === 'ready' && result.log && (
              <>
                <AttemptTrace
                  attempts={result.log.attempts}
                  outcome={{ status: result.log.status, class: result.log.class }}
                />
                <Link className="test-link" to={`/logs/${encodeURIComponent(result.requestId)}`}>
                  {t('test.trace.open')}
                </Link>
              </>
            )}
          </section>
        )}
      </section>
    </div>
  );
}

/**
 * What the relay itself said. The type is shown in words when it is a known one; the relay's
 * own sentence stays as it came (it may be English) and is marked as such.
 */
function ServerText({ type, message }: { type: string; message: string }) {
  const { t } = useTranslation();
  return (
    <div className="test-server">
      <p className="test-outcome__line">
        {isKnownClass(type) && <strong>{classLabel(t, type)} </strong>}
        <Mono>{type}</Mono>
      </p>
      {message && (
        <p className="test-outcome__line">
          <span className="test-server__label">{t('test.server')}</span>{' '}
          <span data-server-text translate="no">
            {message}
          </span>
        </p>
      )}
    </div>
  );
}

/**
 * The relay sends `X-Frapto-Fallback-Reason: <provider>:<class>` (server/chat.go). A class has
 * no colon, a provider id might, so split at the last one.
 */
function fallbackClass(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const i = header.lastIndexOf(':');
  const c = i >= 0 ? header.slice(i + 1) : header;
  return c === '' ? undefined : c;
}

/** Which target answered, and whether it was the first: read from the record, not guessed. */
function ServedLine({ result }: { result: TestResult }) {
  const { t } = useTranslation();
  const target = result.target ?? result.log?.target;
  const attempts = result.log ? sortedAttempts({ attempts: result.log.attempts }) : [];
  const reason =
    fallbackClass(result.fallbackReason) ??
    (attempts.length > 1 ? attempts.find((a) => a.class)?.class : undefined);
  return (
    <>
      <p className="test-outcome__line">
        {target ? (
          <>
            {t('test.served.by')} <Mono className="test-outcome__target">{target}</Mono>
          </>
        ) : (
          t('test.served.noTarget')
        )}
      </p>
      {reason ? (
        <p className="test-outcome__line">
          {t('test.served.fallback', { reason: classLabel(t, reason) })}
        </p>
      ) : result.logState === 'ready' ? (
        <p className="test-outcome__line">{t('test.served.direct')}</p>
      ) : result.logState === 'loading' ? null : (
        <p className="test-outcome__line">{t('test.served.unverified')}</p>
      )}
    </>
  );
}
