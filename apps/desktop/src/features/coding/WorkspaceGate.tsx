// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAnnounce } from '../../app/live/announcer';
import { GATE_KEYS, NOTICE_KEYS, sanitizeShown } from '../../coding/explain';
import { GateFrame } from '../gate/GateFrame';
import { FolderLine } from './FolderLine';
import { useWorkspaces, type OpenedFolder, type RefuseReason } from './useWorkspaces';
import type { WorkspaceApi } from './workspaceApi';
import './workspace.css';

export type { OpenedFolder } from './useWorkspaces';

const REFUSE_KEY = {
  protected: 'coding.gate.refused',
  missing: 'coding.gate.refused_missing',
  unusable: 'coding.gate.refused_unusable',
  failed: 'coding.gate.refused_failed',
} as const satisfies Record<RefuseReason, string>;

/**
 * The way in to the coding screen: Node.js first (without it nothing else is asked and nothing is started),
 * then the folder. A folder is chosen in the computer's own window (the page has no field for a place and
 * passes no path in), or picked from the folders used before, which the shell checks again. `onOpen` is called
 * once, with the folder exactly as the shell stored it, after the folder has passed the shell's rules and the
 * person has seen the not-Git sentence where it applies. The same one-sheet frame as the other gates.
 */
export function WorkspaceGate(p: { api: WorkspaceApi; onOpen: (folder: OpenedFolder) => void }) {
  const { t } = useTranslation();
  const ws = useWorkspaces(p.api, p.onOpen);
  const pickWrap = useRef<HTMLSpanElement>(null);
  const focusPick = () => pickWrap.current?.querySelector('button')?.focus();
  const picking = ws.busy === 'pick';
  const s = ws.state;

  const pickButton = (label: string, variant: 'primary' | 'secondary') => (
    <span className="fd-ws__pick" ref={pickWrap}>
      <Button variant={variant} busy={picking} onClick={() => void ws.pick()}>
        {label}
      </Button>
      {picking && <span className="fd-ws__wait">{t('coding.gate.picking')}</span>}
    </span>
  );

  const folderName = (f: OpenedFolder) =>
    sanitizeShown(f.label === '' ? f.path : f.label, 1_500).text;

  const title = (() => {
    switch (s.kind) {
      case 'checking':
        return t('coding.gate.checking_title');
      case 'node_missing':
        return t(GATE_KEYS.nodeTitle);
      case 'empty':
        return t(GATE_KEYS.empty);
      case 'refused':
        return t('coding.gate.refused_title');
      case 'non_git':
        return t('coding.gate.non_git_title');
      case 'ready':
        return t('coding.gate.opening_title', { name: folderName(s.folder) });
    }
  })();
  useAnnounce('state', s.kind === 'checking' ? '' : title);

  const recent = ws.recent.length > 0 && (s.kind === 'empty' || s.kind === 'refused') && (
    <section className="fd-ws__recent" aria-labelledby="fd-ws-recent">
      <h2 className="fd-ws__recent-title" id="fd-ws-recent">
        {t('coding.gate.recent_title')}
      </h2>
      <ul className="fd-ws__list">
        {ws.recent.slice(0, 20).map((r) => {
          const name = sanitizeShown(r.label === '' ? r.path : r.label, 1_500).text;
          return (
            <li className="fd-ws__row" key={r.path} data-usable={r.usable ? 'true' : 'false'}>
              <FolderLine path={r.path} label={r.label} usable={r.usable} />
              {!r.usable && <p className="fd-ws__note">{t('coding.gate.recent_unusable')}</p>}
              <div className="fd-ws__row-actions">
                {r.usable && (
                  <Button
                    variant="secondary"
                    aria-label={t('coding.gate.recent_open_named', { name })}
                    busy={ws.busy === 'open'}
                    onClick={() => void ws.openRecent(r.path)}
                  >
                    {t('coding.gate.recent_open')}
                  </Button>
                )}
                <Button
                  variant="quiet"
                  aria-label={t('coding.gate.recent_forget_named', { name })}
                  onClick={() => void ws.forget(r.path).then(focusPick)}
                >
                  {t('coding.gate.recent_forget')}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="fd-ws__foot">{t('coding.gate.recent_forget_note')}</p>
    </section>
  );

  let body: ReactNode;
  let actions: ReactNode;
  let cord: 'waiting' | 'failed' | 'idle' | 'partial' | 'complete';
  let word: string;
  switch (s.kind) {
    case 'checking':
      cord = 'waiting';
      word = t('coding.gate.cord.checking');
      body = <p>{t('coding.gate.checking_body')}</p>;
      break;
    case 'node_missing':
      cord = 'failed';
      word = t('coding.gate.cord.node');
      body = (
        <>
          <p>{t(GATE_KEYS.nodeBody)}</p>
          <dl className="fd-ws__facts">
            <div>
              <dt>{t('coding.gate.node_have_label')}</dt>
              <dd>
                {s.major === undefined
                  ? t('coding.gate.node_have_none')
                  : t('coding.gate.node_have_old', { major: s.major })}
              </dd>
            </div>
            <div>
              <dt>{t('coding.gate.node_need_label')}</dt>
              <dd>{t('coding.gate.node_need')}</dd>
            </div>
          </dl>
          <p>{t('coding.gate.node_next')}</p>
        </>
      );
      actions = (
        <Button variant="primary" busy={ws.busy === 'node'} onClick={() => void ws.recheckNode()}>
          {t('coding.gate.node_again')}
        </Button>
      );
      break;
    case 'empty':
      cord = 'idle';
      word = t('coding.gate.cord.empty');
      body = (
        <>
          <p>{t('coding.gate.empty_more')}</p>
          <p className="fd-ws__note">{t('coding.gate.sweep_note')}</p>
        </>
      );
      actions = pickButton(t(GATE_KEYS.pick), 'primary');
      break;
    case 'refused':
      cord = 'failed';
      word = t('coding.gate.cord.refused');
      body = (
        <>
          <p>{t(REFUSE_KEY[s.reason])}</p>
          {s.reason === 'protected' && <p>{t('coding.gate.refused_more')}</p>}
        </>
      );
      actions = pickButton(t('coding.gate.choose_other'), 'primary');
      break;
    case 'non_git':
      cord = 'partial';
      word = t('coding.gate.cord.no_git');
      body = (
        <>
          <p>{t(NOTICE_KEYS.notGit)}</p>
          <p>{t('coding.gate.non_git_body')}</p>
          <div className="fd-ws__subject">
            <FolderLine path={s.folder.path} label={s.folder.label} />
          </div>
        </>
      );
      actions = (
        <>
          {pickButton(t('coding.gate.choose_other'), 'secondary')}
          <Button
            variant="primary"
            busy={ws.busy === 'open'}
            onClick={() => void ws.continueOpen()}
          >
            {t('coding.gate.continue')}
          </Button>
        </>
      );
      break;
    case 'ready':
      cord = 'complete';
      word = t('coding.gate.cord.opening');
      body = <p>{t('coding.gate.opening_body')}</p>;
      break;
  }

  return (
    <GateFrame cord={cord} word={word} title={title} actions={actions} after={recent || undefined}>
      {body}
    </GateFrame>
  );
}
