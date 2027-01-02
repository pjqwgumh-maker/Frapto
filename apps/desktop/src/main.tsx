// SPDX-License-Identifier: Apache-2.0
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ConnectionProvider } from './app/connection/ConnectionProvider';
import { initTheme } from './app/shell/Theme';
import { i18n } from './i18n';
import './index.css';

const root = document.getElementById('root');
if (!root) throw new Error('missing #root');

// /gallery is the specimen page of the design primitives (src/ui/Gallery.tsx). It needs no connection and is
// not part of the product: only a build made with VITE_GALLERY=1 (screenshots, the UI e2e suite) has it.
// The flag is replaced at build time, so the branch and the lazy import behind it are removed from a normal
// build (scripts/check-no-gallery.mjs fails the build check if they are not). ?lang= and ?theme= exist for
// screenshots only.
const withGallery = import.meta.env.VITE_GALLERY === '1';

if (withGallery && window.location.pathname === '/gallery') {
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  document.documentElement.lang = lang;
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset['theme'] = theme;
  void import('./ui/Gallery').then(({ Gallery }) =>
    createRoot(root).render(
      <StrictMode>
        <Gallery lang={lang} />
      </StrictMode>,
    ),
  );
} else if (withGallery && window.location.pathname === '/gallery-workspace') {
  // The specimen scenarios of the coding screen's entry (src/features/coding/GalleryWorkspace.tsx).
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset['theme'] = theme;
  void Promise.all([import('./features/coding/GalleryWorkspace'), i18n.changeLanguage(lang)]).then(
    ([{ GalleryWorkspace, SCENARIOS }]) => {
      document.documentElement.lang = lang;
      const s = params.get('s');
      const scenario = SCENARIOS.find((x) => x === s) ?? 'empty';
      createRoot(root).render(
        <StrictMode>
          <GalleryWorkspace scenario={scenario} />
        </StrictMode>,
      );
    },
  );
} else if (withGallery && window.location.pathname === '/gallery-sessions') {
  // The specimen scenarios of the past conversations (src/features/coding/GallerySessions.tsx).
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset['theme'] = theme;
  void Promise.all([import('./features/coding/GallerySessions'), i18n.changeLanguage(lang)]).then(
    ([{ GallerySessions, SCENARIOS }]) => {
      document.documentElement.lang = lang;
      const s = params.get('s');
      const scenario = SCENARIOS.find((x) => x === s) ?? 'list';
      createRoot(root).render(
        <StrictMode>
          <GallerySessions scenario={scenario} />
        </StrictMode>,
      );
    },
  );
} else if (withGallery && window.location.pathname === '/gallery-ledger') {
  // The specimen scenarios of the ledger flow (src/features/coding/GalleryLedger.tsx).
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset['theme'] = theme;
  void Promise.all([import('./features/coding/GalleryLedger'), i18n.changeLanguage(lang)]).then(
    ([{ GalleryLedger, SCENARIOS }]) => {
      document.documentElement.lang = lang;
      const s = params.get('s');
      const scenario = SCENARIOS.find((x) => x === s) ?? 'done';
      createRoot(root).render(
        <StrictMode>
          <GalleryLedger scenario={scenario} />
        </StrictMode>,
      );
    },
  );
} else if (withGallery && window.location.pathname === '/gallery-diff') {
  // The specimen scenarios of the diff display (src/features/coding/GalleryDiff.tsx).
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset['theme'] = theme;
  void Promise.all([import('./features/coding/GalleryDiff'), i18n.changeLanguage(lang)]).then(
    ([{ GalleryDiff, SCENARIOS }]) => {
      document.documentElement.lang = lang;
      const s = params.get('s');
      const scenario = SCENARIOS.find((x) => x === s) ?? 'basic';
      createRoot(root).render(
        <StrictMode>
          <GalleryDiff scenario={scenario} />
        </StrictMode>,
      );
    },
  );
} else if (withGallery && window.location.pathname === '/gallery-slip') {
  // The specimen scenarios of the approval slip (src/features/coding/GallerySlip.tsx).
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset['theme'] = theme;
  void Promise.all([import('./features/coding/GallerySlip'), i18n.changeLanguage(lang)]).then(
    ([{ GallerySlip, SCENARIOS }]) => {
      document.documentElement.lang = lang;
      const s = params.get('s');
      const scenario = SCENARIOS.find((x) => x === s) ?? 'single';
      createRoot(root).render(
        <StrictMode>
          <GallerySlip scenario={scenario} />
        </StrictMode>,
      );
    },
  );
} else if (withGallery && window.location.pathname === '/gallery-undo') {
  // The specimen scenarios of Undo (src/features/coding/GalleryUndo.tsx).
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset['theme'] = theme;
  void Promise.all([import('./features/coding/GalleryUndo'), i18n.changeLanguage(lang)]).then(
    ([{ GalleryUndo, SCENARIOS }]) => {
      document.documentElement.lang = lang;
      const s = params.get('s');
      const scenario = SCENARIOS.find((x) => x === s) ?? 'idle';
      createRoot(root).render(
        <StrictMode>
          <GalleryUndo scenario={scenario} />
        </StrictMode>,
      );
    },
  );
} else if (withGallery && window.location.pathname === '/gallery-composer') {
  // The specimen scenarios of the request field and the mode picker (src/features/coding/GalleryComposer.tsx).
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset['theme'] = theme;
  void Promise.all([import('./features/coding/GalleryComposer'), i18n.changeLanguage(lang)]).then(
    ([{ GalleryComposer, SCENARIOS }]) => {
      document.documentElement.lang = lang;
      const s = params.get('s');
      const scenario = SCENARIOS.find((x) => x === s) ?? 'idle';
      createRoot(root).render(
        <StrictMode>
          <GalleryComposer scenario={scenario} />
        </StrictMode>,
      );
    },
  );
} else {
  // The stored theme and language are applied before the first paint.
  initTheme();
  document.documentElement.lang = i18n.language === 'ja' ? 'ja' : 'en';
  createRoot(root).render(
    <StrictMode>
      <ConnectionProvider>
        <App />
      </ConnectionProvider>
    </StrictMode>,
  );
}
