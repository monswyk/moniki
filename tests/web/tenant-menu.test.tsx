// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

/** Session in two tenants with `alpha` selected (card F2 e2e scenario). */
const twoTenants = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'alpha', name: 'Alpha World', role: 'admin' },
  tenants: [
    { key: 'alpha', name: 'Alpha World', role: 'admin' },
    { key: 'beta', name: 'Beta World', role: 'user' },
  ],
};

const soloTenant = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'alpha', name: 'Alpha World', role: 'admin' },
  tenants: [{ key: 'alpha', name: 'Alpha World', role: 'admin' }],
};

const betaSummary = { key: 'beta', name: 'Beta World', role: 'user' };

function stubs(postStatus = 200): Record<string, { status?: number; body: unknown }> {
  return {
    'GET /api/auth/me': { body: twoTenants },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    'POST /api/auth/tenant': { status: postStatus, body: betaSummary },
  };
}

/** The shell appears once the auth.me query resolves (async by design). */
async function trigger(): Promise<HTMLButtonElement> {
  return (await screen.findByRole('button', {
    name: 'Alpha World',
  })) as HTMLButtonElement;
}

function tenantMenu(): HTMLElement {
  return screen.getByRole('menu', { name: 'Tenant' });
}

function row(name: string): HTMLButtonElement {
  return screen.getByRole('menuitemradio', { name }) as HTMLButtonElement;
}

function focusedText(): string {
  return (document.activeElement as HTMLElement).textContent ?? '';
}

describe('header tenant selector (card F2)', () => {
  it('is a menu button that opens rows for every tenant and marks the current one', async () => {
    mockFetch(stubs());
    renderApp('/t/alpha');

    const button = await trigger();
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');

    const rows = screen.getAllByRole('menuitemradio');
    expect(
      rows.map((item) => item.querySelector('.tenant-select__item-name')?.textContent),
    ).toEqual(['Alpha World', 'Beta World']);
    expect(row('Alpha World').getAttribute('aria-checked')).toBe('true');
    expect(row('Beta World').getAttribute('aria-checked')).toBe('false');
    // The current row carries the trailing check mark.
    expect(row('Alpha World').querySelector('svg')).not.toBeNull();
    expect(row('Beta World').querySelector('svg')).toBeNull();
  });

  it('switches tenants through the select-tenant service and opens the new home', async () => {
    const fetchMock = mockFetch(stubs());
    renderApp('/t/alpha');

    fireEvent.click(await trigger());
    fireEvent.click(row('Beta World'));

    await waitFor(() => expect(locationText()).toBe('/t/beta'));
    const calls = fetchMock.mock.calls.map(
      (call) => [call[0], (call[1] as RequestInit | undefined)?.body] as const,
    );
    expect(calls).toContainEqual(['/api/auth/tenant', JSON.stringify({ tenantKey: 'beta' })]);
    // The selector (and the auth.me cache behind it) now shows the new tenant.
    await waitFor(() => expect(screen.queryByText('Beta World')).not.toBeNull());
    // No trip through the tenant picker page.
    expect(calls.map((call) => call[0])).not.toContain('/select-tenant');
  });

  it('choosing the current tenant only closes the menu', async () => {
    const fetchMock = mockFetch(stubs());
    renderApp('/t/alpha');

    fireEvent.click(await trigger());
    fireEvent.click(row('Alpha World'));

    expect(screen.queryByRole('menu')).toBeNull();
    expect(locationText()).toBe('/t/alpha');
    expect(
      fetchMock.mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === 'POST'),
    ).toBe(false);
  });

  it('shows a toast when the switch fails and stays in the current tenant', async () => {
    mockFetch(stubs(500));
    renderApp('/t/alpha');

    fireEvent.click(await trigger());
    fireEvent.click(row('Beta World'));

    expect(await screen.findByText('Could not switch to Beta World.')).toBeTruthy();
    expect(locationText()).toBe('/t/alpha');
  });

  it('moves through the rows with arrows, Home and End and back with Escape', async () => {
    mockFetch(stubs());
    renderApp('/t/alpha');

    const button = await trigger();
    await trigger();
    button.focus();
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    // Opening focuses the first row; arrows cycle with wrap.
    await waitFor(() => expect(focusedText()).toContain('Alpha World'));
    fireEvent.keyDown(tenantMenu(), { key: 'ArrowDown' });
    expect(focusedText()).toContain('Beta World');
    fireEvent.keyDown(tenantMenu(), { key: 'ArrowDown' });
    expect(focusedText()).toContain('Alpha World');
    fireEvent.keyDown(tenantMenu(), { key: 'ArrowUp' });
    expect(focusedText()).toContain('Beta World');
    fireEvent.keyDown(tenantMenu(), { key: 'Home' });
    expect(focusedText()).toContain('Alpha World');
    fireEvent.keyDown(tenantMenu(), { key: 'End' });
    expect(focusedText()).toContain('Beta World');

    // Escape closes the menu and returns focus to the selector button.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);

    // ArrowUp on the trigger opens at the last row (avatar menu behaviour).
    await trigger();
    fireEvent.keyDown(button, { key: 'ArrowUp' });
    await waitFor(() => expect(focusedText()).toContain('Beta World'));
  });

  it('closes on outside clicks and never keeps both header menus open', async () => {
    mockFetch(stubs());
    renderApp('/t/alpha');

    fireEvent.click(await trigger());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(await trigger());
    expect(screen.getByRole('menu', { name: 'Tenant' })).toBeTruthy();
    // The avatar menu (shared logic) opens and closes the tenant menu.
    fireEvent.click(screen.getByRole('button', { name: 'Ada' }));
    expect(screen.queryByRole('menu', { name: 'Tenant' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy();
  });

  it('shows name and initial without chevron or menu for a single membership', async () => {
    mockFetch({
      'GET /api/auth/me': { body: soloTenant },
      'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    });
    renderApp('/t/alpha');
    await screen.findByText('Welcome');

    const chip = document.querySelector<HTMLElement>('.tenant-select__trigger');
    if (chip === null) {
      throw new Error('the tenant selector is missing');
    }
    expect(chip.tagName).toBe('SPAN');
    expect(chip.getAttribute('aria-haspopup')).toBeNull();
    expect(chip.querySelector('svg')).toBeNull();
    expect(chip.textContent).toContain('Alpha World');
    fireEvent.click(chip);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('has no link to /select-tenant anymore', async () => {
    mockFetch(stubs());
    renderApp('/t/alpha');
    await screen.findByText('Welcome');

    expect(document.querySelector('a[href="/select-tenant"]')).toBeNull();
  });

  it('keeps the theme toggle between tenant selector and avatar', async () => {
    mockFetch(stubs());
    renderApp('/t/alpha');
    await screen.findByText('Welcome');

    const header = document.querySelector('.app-topbar');
    const order = (element: Element): number =>
      Array.from(header?.querySelectorAll('*') ?? []).indexOf(element);
    const theme = screen.getByRole('button', {
      name: 'Switch between light and dark theme',
    });
    const avatar = screen.getByRole('button', { name: 'Ada' });
    expect(order(await trigger())).toBeLessThan(order(theme));
    expect(order(theme)).toBeLessThan(order(avatar));
  });
});
