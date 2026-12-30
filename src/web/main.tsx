// Self-hosted fonts, no external requests (docs/spec/09): Inter for UI text,
// JetBrains Mono for code, Julius Sans One for the wordmark only (README §Brand).
import '@fontsource-variable/inter';
import '@fontsource/jetbrains-mono';
import '@fontsource/julius-sans-one';

// Style layers (docs/spec/09): tokens first, then base, then the layout shell.
import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/nav.css';
import './styles/content.css';
import './styles/editor.css';
import './styles/page-screen.css';
import './styles/vault-doc.css';
import './styles/settings.css';
import './styles/help.css';
import './styles/users.css';
import './styles/tenants.css';
import './styles/versions.css';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initWebI18n } from './i18n';
import { applyTheme, readThemePreference, ThemeProvider } from './theme';

initWebI18n();

// Paint the stored theme before the first render to avoid a flash.
applyTheme(readThemePreference());

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('index.html is missing the #root element');
}

createRoot(rootElement).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </QueryClientProvider>
  </StrictMode>,
);
