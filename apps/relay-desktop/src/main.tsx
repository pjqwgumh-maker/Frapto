// SPDX-License-Identifier: Apache-2.0
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import i18n from './i18n';
import { initTheme } from './app/shell/Theme';
import './index.css';

const root = document.getElementById('root');
if (!root) throw new Error('missing #root');

document.documentElement.lang = i18n.language;
initTheme();

// /gallery is the design specimen page the UI e2e suite checks. It has no connection and
// needs none, and it is not part of the product: `vite dev` and the e2e build
// (VITE_GALLERY=1, see playwright.config.ts) include it, a normal build does not. The flag
// is replaced at build time, so the branch and the lazy import behind it are removed from
// the shipped bundle (scripts/check-no-gallery.mjs checks that). ?lang= and ?theme= exist
// for screenshots only.
const withGallery = import.meta.env.DEV || import.meta.env.VITE_GALLERY === '1';

function renderApp(el: HTMLElement) {
  createRoot(el).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

if (withGallery && window.location.pathname === '/gallery') {
  const params = new URLSearchParams(window.location.search);
  const lang = params.get('lang') === 'ja' ? 'ja' : 'en';
  document.documentElement.lang = lang;
  const t = params.get('theme');
  if (t === 'dark' || t === 'light') document.documentElement.dataset['theme'] = t;
  void import('@frapto/ui/gallery').then(({ Gallery }) =>
    createRoot(root).render(
      <StrictMode>
        <Gallery lang={lang} />
      </StrictMode>,
    ),
  );
} else {
  renderApp(root);
}
