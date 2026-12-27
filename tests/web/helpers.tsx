import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { AppRoutes } from '../../src/web/App';
import { ToastProvider } from '../../src/web/components/toast';
import { initWebI18n } from '../../src/web/i18n';

/** Web tests run per file; the i18next instance must serve the real bundle. */
initWebI18n();

// Node >= 26 defines a global `localStorage` accessor that shadows jsdom's
// Storage and returns `undefined` unless --localstorage-file is passed. The
// app tolerates that (try/catch), but persistence tests need a working store,
// so an in-memory one is installed here once per module.
if (!window.localStorage) {
  const memory = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      clear: () => memory.clear(),
      getItem: (key: string) => memory.get(key) ?? null,
      key: (index: number) => [...memory.keys()][index] ?? null,
      get length() {
        return memory.size;
      },
      removeItem: (key: string) => void memory.delete(key),
      setItem: (key: string, value: string) => void memory.set(key, String(value)),
    },
  });
}

// jsdom's Element.prototype.scrollIntoView throws "not implemented"; the
// tree reveals the current row with it (spec 10 §1), so tests record the
// calls instead of scrolling.
export const scrolledIntoView: Element[] = [];

Element.prototype.scrollIntoView = function scrollIntoView(this: Element): void {
  scrolledIntoView.push(this);
};

interface MockResponse {
  status?: number;
  body: unknown;
  /** Reject with a `TypeError` the way a real network failure does (card F1). */
  networkError?: boolean;
  /** Hold the response until this promise settles (busy-state tests). */
  holdUntil?: Promise<unknown>;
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
    if (entry.networkError === true) {
      throw new TypeError('Failed to fetch');
    }
    if (entry.holdUntil !== undefined) {
      await entry.holdUntil;
    }
    return new Response(JSON.stringify(entry.body), {
      status: entry.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// jsdom has no window.matchMedia; the app shell consults it for the narrow
// (drawer) layout. mockMatchMedia(narrow: true) opts a test into drawers.
let narrowMatches = false;

export function mockMatchMedia(narrow: boolean): void {
  narrowMatches = narrow;
}

type MqlListener = (event: { matches: boolean }) => void;

function installMatchMedia(): void {
  const listeners = new Set<MqlListener>();
  const mediaQueryList = {
    addEventListener: (_type: string, listener: MqlListener) => void listeners.add(listener),
    addListener: (listener: MqlListener) => listeners.add(listener),
    dispatchEvent: () => false,
    matches: narrowMatches,
    media: '',
    onchange: null,
    removeEventListener: (_type: string, listener: MqlListener) => void listeners.delete(listener),
    removeListener: (listener: MqlListener) => listeners.delete(listener),
  };
  vi.stubGlobal('matchMedia', (query: string) => ({ ...mediaQueryList, media: query }));
}

export function testQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

export function renderWithProviders(ui: ReactElement) {
  installMatchMedia();
  // ToastProvider is part of the app shell; the editor tree (voice button,
  // image upload) uses useToast, so component tests mount the same shell.
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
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
    narrowMatches = false;
    delete document.documentElement.dataset.theme;
    scrolledIntoView.length = 0;
    try {
      window.localStorage.clear();
    } catch {
      // Storage can be unavailable; then there is nothing to clear.
    }
  });
}
