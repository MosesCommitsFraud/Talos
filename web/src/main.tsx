import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { i18nReady } from './i18n';
import { reloadIfOutdated } from './lib/newVersion';
import './styles/index.css';

// A chunk that cannot be fetched is gone since an update.
window.addEventListener('vite:preloadError', () => void reloadIfOutdated());

void i18nReady.then(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
);
