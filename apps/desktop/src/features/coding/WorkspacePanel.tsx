// SPDX-License-Identifier: Apache-2.0
import { useTranslation } from 'react-i18next';
import { FolderLine } from './FolderLine';
import { SessionIndex } from './SessionIndex';
import { TrustNote } from './TrustNote';
import type { TrustStatus } from './useFolderTrust';
import type { SessionListApi } from './useSessionList';
import './sessions.css';
import './workspace.css';

/**
 * The left column of the coding screen: the folder that was chosen, whether its settings files are being read
 * (shown only, with no way to change it here), and the conversations that were had in it. It holds no state of its
 * own and takes no path from anywhere: the folder is the one the person chose, the list is that folder's.
 */
export function WorkspacePanel(p: {
  folder: { path: string; label: string };
  trust: TrustStatus;
  index: SessionListApi;
}) {
  const { t } = useTranslation();
  return (
    <aside className="fd-side" aria-label={t('coding.panel.folder')}>
      <div className="fd-side__folder">
        <p className="fd-side__label">{t('coding.panel.folder')}</p>
        <FolderLine path={p.folder.path} label={p.folder.label} />
      </div>
      {p.trust.kind === 'ready' && <TrustNote trust={p.trust.view} />}
      {p.trust.kind === 'loading' && (
        <p className="fd-side__plain">{t('coding.panel.trust_loading')}</p>
      )}
      {p.trust.kind === 'failed' && (
        <p className="fd-side__plain">{t('coding.panel.trust_failed')}</p>
      )}
      <SessionIndex index={p.index} />
    </aside>
  );
}
