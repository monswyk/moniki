// Self-hosted fonts, no external requests (docs/spec/09): Inter for UI text,
// JetBrains Mono for code.
import '@fontsource-variable/inter';
import '@fontsource/jetbrains-mono';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initWebI18n } from './i18n';

initWebI18n();

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('index.html is missing the #root element');
}

createRoot(rootElement).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
