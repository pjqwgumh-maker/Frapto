// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { Component, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { GateFrame } from '../features/connect/GateFrame';

/**
 * What the window shows when a screen throws while rendering. The words are fixed and translated:
 * the error's message and stack are never put on screen (they can quote state, and a token or a
 * key value must not reach a screenshot or a bug report by accident). The only action is a reload.
 */
export function CrashScreen() {
  const { t } = useTranslation();
  return (
    <GateFrame cord="refused">
      <div role="alert">
        <h1 className="app-gate__title">{t('crash.title')}</h1>
        <p>{t('crash.body')}</p>
      </div>
      <Button variant="primary" onClick={() => window.location.reload()}>
        {t('crash.reload')}
      </Button>
    </GateFrame>
  );
}

/** `errorElement` for the router: replaces react-router's own "Unexpected Application Error" page. */
export function RouteErrorScreen() {
  return <CrashScreen />;
}

/** Catches what the router cannot (the providers around it and the router itself). */
export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? <CrashScreen /> : this.props.children;
  }
}
