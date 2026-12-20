// SPDX-License-Identifier: Apache-2.0
import { Gallery, type GalleryLang } from '@frapto/ui/gallery';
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

// /gallery is the design specimen page the UI e2e suite checks (Task 4). It has
// no connection and needs none. ?lang= and ?theme= exist for screenshots only.
if (window.location.pathname === '/gallery') {
  const params = new URLSearchParams(window.location.search);
  const lang: GalleryLang = params.get('lang') === 'ja' ? 'ja' : 'en';
  document.documentElement.lang = lang;
  const t = params.get('theme');
  if (t === 'dark' || t === 'light') document.documentElement.dataset['theme'] = t;
  createRoot(root).render(
    <StrictMode>
      <Gallery lang={lang} />
    </StrictMode>,
  );
} else {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
