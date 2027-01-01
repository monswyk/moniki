// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router';
import { AppLayout, useSidebarToggle } from '../../src/web/components/AppLayout';
import { STORAGE_KEYS } from '../../src/web/storage';
import {
  installCleanup,
  mockFetch,
  mockMatchMedia,
  renderApp,
  renderWithProviders,
} from './helpers';

installCleanup();

const selected = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

const anonymous = {
  status: 401,
  body: { error: { code: 'unauthorized', message: 'Authentication required' } },
};

const stubs = {
  'GET /api/auth/me': { body: selected },
  'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
};

function renderLayout(): void {
  cleanup();
  renderWithProviders(
    <MemoryRouter initialEntries={['/t/acme']}>
      <AppLayout
        tenantKey="acme"
        tenantName="Acme"
        tenants={[{ key: 'acme', name: 'Acme', role: 'admin' }]}
        userName="Ada"
        sidebar={<p>Tree slot</p>}
        rightSidebar={<p>Panel slot</p>}
        breadcrumbs={<span>Breadcrumb</span>}
      >
        <p>Page content</p>
      </AppLayout>
    </MemoryRouter>,
  );
}

/** Card H1: stands in for NavTree's collapse icon — AppLayout owns the
 * collapsed state and hands the toggle through the sidebar context. */
function CollapseProbe() {
  const toggle = useSidebarToggle();
  return (
    <button type="button" onClick={() => toggle?.()}>
      probe collapse
    </button>
  );
}

function renderLayoutWithProbe(): void {
  cleanup();
  renderWithProviders(
    <MemoryRouter initialEntries={['/t/acme']}>
      <AppLayout
        tenantKey="acme"
        tenantName="Acme"
        tenants={[{ key: 'acme', name: 'Acme', role: 'admin' }]}
        userName="Ada"
        sidebar={<CollapseProbe />}
      >
        <p>Page content</p>
      </AppLayout>
    </MemoryRouter>,
  );
}

function shell(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.app-shell');
  if (element === null) {
    throw new Error('no .app-shell rendered');
  }
  return element;
}

function query(selector: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(selector);
}

function storageValue(key: string): string | null {
  return window.localStorage.getItem(key);
}

describe('app layout', () => {
  it('wraps the tenant route in the shell with tenant name and footer', async () => {
    mockFetch(stubs);
    renderApp('/t/acme');

    expect(await screen.findByText('Welcome')).toBeTruthy();
    expect(query('.app-topbar__brand')?.textContent).toBe('Acme');
    expect(query('main.app-main')).toBeTruthy();
    await waitFor(() => expect(query('.app-footer')?.textContent).toContain('Moniki 0.0.0-test'));
    // Card U13: the footer shows the version only, never the commit SHA.
    expect(query('.app-footer')?.textContent).not.toContain('deadbee');
  });

  it('header carries wordmark, tenant switcher, search field and theme toggle', async () => {
    mockFetch(stubs);
    renderApp('/t/acme');
    await screen.findByText('Welcome');

    expect(query('.app-topbar .wordmark')).toBeTruthy();
    expect(query('.app-topbar__home')?.getAttribute('href')).toBe('/t/acme');
    expect(query('.tenant-select__trigger')?.textContent).toContain('Acme');
    expect(screen.getByRole('searchbox', { name: 'Search' })).toBeTruthy();
    expect(query('.topbar-search kbd')?.textContent).toBe('⌘K');
    expect(
      screen.getByRole('button', { name: 'Switch between light and dark theme' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ada' })?.textContent).toBe('AD');

    // Card H1 (spec 10 §11): the collapse toggle left the header — the
    // wordmark is its first element (no gap), and no header control toggles
    // the navigation; while the tree is expanded there is no rail either.
    const topbar = query('.app-topbar');
    expect(topbar?.firstElementChild?.classList.contains('app-topbar__home')).toBe(true);
    expect(screen.queryByRole('button', { name: /navigation/i })).toBeNull();
    expect(query('.app-left-rail')).toBeNull();
  });

  it('renders the login split with the brand panel and the sign-in form', async () => {
    mockFetch({
      'GET /api/auth/me': anonymous,
      'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    });
    renderApp('/login');

    await screen.findByRole('heading', { level: 1, name: 'Knowledge you can find.' });
    expect(query('.login-brand .wordmark')).toBeTruthy();
    expect(query('.login-form-area .card h2')?.textContent).toBe('Sign in');
  });

  it('sets and persists data-theme on the html element when the theme toggles', async () => {
    mockFetch(stubs);
    renderApp('/t/acme');
    await screen.findByText('Welcome');

    fireEvent.click(screen.getByRole('button', { name: 'Switch between light and dark theme' }));

    expect(document.documentElement.getAttribute('data-theme')).toBe('moniki');
    expect(JSON.parse(storageValue(STORAGE_KEYS.theme) ?? '{}').theme).toBe('moniki');

    // A fresh mount restores the stored choice.
    cleanup();
    renderApp('/t/acme');
    await screen.findByText('Welcome');
    expect(document.documentElement.getAttribute('data-theme')).toBe('moniki');
  });

  it('collapses the tree from the tree toggle, shows the rail and remembers it', async () => {
    mockFetch(stubs);
    renderLayoutWithProbe();

    fireEvent.click(screen.getByRole('button', { name: 'probe collapse' }));
    expect(shell().classList.contains('is-left-collapsed')).toBe(true);
    expect(storageValue(STORAGE_KEYS.leftCollapsed)).toBe('1');
    // Card H1 (spec 10 §11): the collapsed panel leaves the left rail.
    expect(query('.app-left-rail')).toBeTruthy();

    renderLayoutWithProbe();
    expect(shell().classList.contains('is-left-collapsed')).toBe(true);

    // The rail is the way back; expanding removes it again.
    fireEvent.click(screen.getByRole('button', { name: 'Expand tree' }));
    expect(shell().classList.contains('is-left-collapsed')).toBe(false);
    expect(storageValue(STORAGE_KEYS.leftCollapsed)).toBe('0');
    expect(query('.app-left-rail')).toBeNull();
  });

  it('persists the dragged sidebar width and clamps it to 220-480 px', async () => {
    mockFetch(stubs);
    renderLayout();

    const resizer = query('.app-resizer');
    if (resizer === null) {
      throw new Error('resizer missing in wide mode');
    }
    expect(resizer.getAttribute('aria-valuenow')).toBe('272');

    fireEvent.pointerDown(resizer, { clientX: 300 });
    const move = new Event('pointermove', { bubbles: true });
    Object.defineProperty(move, 'clientX', { value: 320 });
    fireEvent(window, move);
    fireEvent(window, new Event('pointerup', { bubbles: true }));

    await waitFor(() => expect(storageValue(STORAGE_KEYS.leftWidth)).toBe('320'));
    expect(query('.app-resizer')?.getAttribute('aria-valuenow')).toBe('320');

    // Keyboard resizing keeps working after a drag (React key handler).
    fireEvent.keyDown(query('.app-resizer') as HTMLElement, { key: 'ArrowRight' });
    await waitFor(() => expect(storageValue(STORAGE_KEYS.leftWidth)).toBe('336'));

    // Out-of-range stored widths are clamped on the next mount (max 480).
    window.localStorage.setItem(STORAGE_KEYS.leftWidth, '900');
    renderLayout();
    const clamped = query('.app-resizer') as HTMLElement;
    expect(clamped.getAttribute('aria-valuenow')).toBe('480');
    fireEvent.keyDown(clamped, { key: 'ArrowRight' });
    await waitFor(() => expect(storageValue(STORAGE_KEYS.leftWidth)).toBe('480'));
  });

  it('turns the left sidebar into a drawer below the breakpoint', () => {
    mockFetch(stubs);
    mockMatchMedia(true);
    renderLayout();

    expect(shell().classList.contains('is-narrow')).toBe(true);
    const sidebar = query('.app-sidebar');
    expect(sidebar?.classList.contains('is-drawer')).toBe(true);
    expect(sidebar?.classList.contains('is-open')).toBe(false);
    expect(sidebar?.hasAttribute('inert')).toBe(true);
    expect(query('.app-scrim')).toBeNull();
    // Card H1: on narrow screens the rail takes over opening the drawer.
    expect(query('.app-left-rail')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Expand tree' }));
    expect(query('.app-sidebar')?.classList.contains('is-open')).toBe(true);
    expect(query('.app-sidebar')?.hasAttribute('inert')).toBe(false);

    const scrim = query('.app-scrim');
    expect(scrim).toBeTruthy();
    fireEvent.click(scrim as HTMLElement);
    expect(query('.app-sidebar')?.classList.contains('is-open')).toBe(false);
  });

  it('keeps the right sidebar in the flow below the wrap breakpoint', () => {
    mockFetch(stubs);
    mockMatchMedia(true);
    renderLayout();

    const rightbar = query('.app-rightbar');
    expect(rightbar).toBeTruthy();
    expect(rightbar?.classList.contains('is-drawer')).toBe(false);
    expect(rightbar?.hasAttribute('inert')).toBe(false);
  });

  it('collapses the right sidebar and remembers it in wide mode', () => {
    mockFetch(stubs);
    renderLayout();

    fireEvent.click(screen.getByRole('button', { name: 'Toggle side panel' }));
    expect(shell().classList.contains('is-right-collapsed')).toBe(true);
    expect(storageValue(STORAGE_KEYS.rightCollapsed)).toBe('1');

    renderLayout();
    expect(shell().classList.contains('is-right-collapsed')).toBe(true);
  });
});
