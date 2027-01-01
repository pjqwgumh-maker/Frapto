// SPDX-License-Identifier: Apache-2.0
import { Button, EmptyState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';

const EXAMPLES = ['flow', 'failures', 'config'] as const;

/** No routes: one way forward. No conversation yet: three example questions that only fill the box. */
export function AssistantEmpty(p: {
  kind: 'noRoutes' | 'noTurns';
  onGo(): void;
  onPick(q: string): void;
}) {
  const { t } = useTranslation();
  if (p.kind === 'noRoutes')
    return (
      <EmptyState
        title={t('assistant.empty.noRoutes.title')}
        body={t('assistant.empty.noRoutes.body')}
        action={
          <Button variant="primary" onClick={p.onGo}>
            {t('assistant.empty.noRoutes.action')}
          </Button>
        }
      />
    );
  return (
    <EmptyState
      rule={false}
      title={t('assistant.empty.title')}
      body={t('assistant.empty.body')}
      action={
        <ul className="as-examples">
          {EXAMPLES.map((k) => (
            <li key={k}>
              <Button variant="secondary" onClick={() => p.onPick(t(`assistant.example.${k}`))}>
                {t(`assistant.example.${k}`)}
              </Button>
            </li>
          ))}
        </ul>
      }
    />
  );
}
