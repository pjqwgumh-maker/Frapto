// SPDX-License-Identifier: Apache-2.0
import { setTheme, type ThemeChoice } from '@frapto/ui';
import { Gallery, type GalleryLang } from '@frapto/ui/gallery';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';

// Task 4 placeholder: the app shell (Task 5) replaces this. Until then the design
// specimen page is the only screen. ?lang= and ?theme= exist for screenshots.
const params = new URLSearchParams(window.location.search);
const lang: GalleryLang = params.get('lang') === 'ja' ? 'ja' : 'en';
const theme = params.get('theme');
document.documentElement.lang = lang;
setTheme(theme === 'dark' || theme === 'light' ? (theme satisfies ThemeChoice) : 'system');

const root = document.getElementById('root');
if (!root) throw new Error('missing #root');
createRoot(root).render(
  <StrictMode>
    <Gallery lang={lang} />
  </StrictMode>,
);
