import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { AppRoutes } from '../../src/web/App';
import { initWebI18n } from '../../src/web/i18n';

/** Web tests run per file; the i18next instance must serve the real bundle. */
initWebI18n();

interface MockResponse {
  status?: number;
  body: unknown;
}

/** Stubs global.fetch keyed by "METHOD /path"; anything unlisted throws. */
export function mockFetch(responses: Record<string, MockResponse>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const entry = responses[`${method} ${url}`];
    if (entry === undefined) {
      throw new Error(`mockFetch: unexpected ${method} ${url}`);
    }
    return new Response(JSON.stringify(entry.body), {
      status: entry.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

export function testQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

export function renderWithProviders(ui: ReactElement) {
  return render(<QueryClientProvider client={testQueryClient()}>{ui}</QueryClientProvider>);
}

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

/** Renders the route table under MemoryRouter plus a location readout. */
export function renderApp(initialPath: string) {
  return renderWithProviders(
    <MemoryRouter initialEntries={[initialPath]}>
      <AppRoutes />
      <LocationDisplay />
    </MemoryRouter>,
  );
}

export function locationText(): string {
  const element = document.querySelector('[data-testid="location"]');
  return element?.textContent ?? '';
}

/** Registers per-test teardown; call once at the top of every web test file. */
export function installCleanup(): void {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
}
