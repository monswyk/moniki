// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';
import { AppLayout } from '../../src/web/components/AppLayout';
import { installCleanup, mockFetch, renderWithProviders } from './helpers';

installCleanup();

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

/** Renders the app shell under MemoryRouter plus a location readout. */
function renderLayout() {
  const fetchMock = mockFetch({
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    'POST /api/auth/logout': { body: {} },
  });
  renderWithProviders(
    <MemoryRouter initialEntries={['/t/acme']}>
      <AppLayout
        tenantKey="acme"
        tenantName="Acme"
        tenants={[{ key: 'acme', name: 'Acme', role: 'admin' }]}
        userName="Ada Lovelace"
      >
        <p>Page content</p>
      </AppLayout>
      <LocationDisplay />
    </MemoryRouter>,
  );
  return fetchMock;
}

function avatar(): HTMLElement {
  return screen.getByRole('button', { name: 'Ada Lovelace' });
}

function items(): HTMLElement[] {
  return within(screen.getByRole('menu')).getAllByRole('menuitem');
}

function locationText(): string {
  return screen.getByTestId('location').textContent ?? '';
}

describe('avatar menu (card U13)', () => {
  it('opens on click with the three menu entries and menu semantics', () => {
    renderLayout();
    const button = avatar();
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');

    // Native Enter/Space activation of a <button> dispatches the same click.
    fireEvent.click(button);

    expect(button.getAttribute('aria-expanded')).toBe('true');
    const list = screen.getByRole('menu');
    expect(
      within(list)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Settings', 'Help', 'Sign out']);
  });

  it('closes on Escape and returns focus to the avatar button', () => {
    renderLayout();
    fireEvent.click(avatar());
    const list = screen.getByRole('menu');

    fireEvent.keyDown(list, { key: 'Escape' });

    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(avatar());
  });

  it('closes on a click outside the menu', () => {
    renderLayout();
    fireEvent.click(avatar());
    expect(screen.getByRole('menu')).toBeTruthy();

    fireEvent.pointerDown(document.body);

    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens with the keyboard and moves focus through the items with arrow keys', () => {
    renderLayout();
    const button = avatar();

    // ArrowDown opens with focus on the first item (WAI-ARIA menu button).
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    const [settings, help, signOut] = items();
    expect(document.activeElement).toBe(settings);

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(help);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(signOut);

    // Arrow keys wrap around at the ends.
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(settings);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(signOut);
  });

  it('ArrowUp opens the menu on the last item', () => {
    renderLayout();
    fireEvent.keyDown(avatar(), { key: 'ArrowUp' });
    const [, , signOut] = items();
    expect(document.activeElement).toBe(signOut);
  });

  it('routes to /settings from the Settings entry and closes the menu', () => {
    renderLayout();
    fireEvent.click(avatar());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));

    expect(screen.queryByRole('menu')).toBeNull();
    expect(locationText()).toBe('/settings');
  });

  it('calls the logout endpoint from the Sign out entry and lands on the login page', async () => {
    const fetchMock = renderLayout();
    fireEvent.click(avatar());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/logout',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    await waitFor(() => {
      expect(locationText()).toBe('/login');
    });
  });
});
