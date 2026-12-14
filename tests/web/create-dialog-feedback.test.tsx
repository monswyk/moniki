// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { installCleanup, locationText, mockFetch, renderApp } from './helpers';

installCleanup();

/**
 * Card F1: the create dialogs give feedback instead of failing silently.
 * The "New organization" dialog stands in for the shared form helper: an
 * invalid key shows a field error and sends nothing, a valid create sends
 * exactly one request and closes, 409 `key_taken` lands on the key field, a
 * network failure shows its own message above the buttons, and while the
 * request runs the submit button is busy and disabled.
 */

const orgNew = '01927abf-0000-7000-8000-000000000021';

const me = {
  user: { id: 'u-1', email: 'ada@example.com', name: 'Ada', isInstanceAdmin: false, locale: 'en' },
  tenant: { key: 'acme', name: 'Acme', role: 'admin' },
  tenants: [{ key: 'acme', name: 'Acme', role: 'admin' }],
};

const createdOrg = {
  id: orgNew,
  key: 'test-org',
  name: 'Test Org',
  description: null,
  position: 1024,
};

/** Stubs for the app shell on `/t/acme/new-org` and for the organization
 * page the dialog navigates to after a successful create. */
function stubsFor(extra: Record<string, unknown>) {
  return {
    'GET /api/auth/me': { body: me },
    'GET /api/system/info': { body: { version: '0.0.0-test', commit: 'deadbee' } },
    'GET /api/organizations': { body: { organizations: [createdOrg] } },
    'GET /api/tree?rootType=tenant&depth=2': {
      body: {
        nodes: [
          {
            type: 'organization',
            id: orgNew,
            title: 'Test Org',
            position: 1024,
            hasChildren: false,
            children: [],
          },
        ],
      },
    },
    [`GET /api/organizations/${orgNew}`]: { body: { ...createdOrg, role: 'admin' } },
    [`GET /api/organizations/${orgNew}/projects`]: { body: { projects: [] } },
    [`GET /api/tree?rootType=organization&rootId=${orgNew}&depth=2`]: {
      body: {
        nodes: [
          {
            type: 'organization',
            id: orgNew,
            title: 'Test Org',
            position: 1024,
            hasChildren: false,
            children: [],
          },
        ],
      },
    },
    ...extra,
  };
}

function postCalls(fetchMock: { mock: { calls: unknown[][] } }): RequestInit[] {
  return fetchMock.mock.calls
    .filter((call) => (call[1] as RequestInit | undefined)?.method === 'POST')
    .map((call) => call[1] as RequestInit);
}

async function openOrgDialog(): Promise<HTMLElement> {
  const dialog = await screen.findByRole('dialog', { name: 'New organization' });
  return dialog;
}

describe('create organization dialog feedback (card F1)', () => {
  it('shows the key field error for an uppercase key and sends no request', async () => {
    const fetchMock = mockFetch(stubsFor({}));
    renderApp('/t/acme/new-org');
    const dialog = await openOrgDialog();
    const keyInput = within(dialog).getByLabelText('Key');

    fireEvent.input(keyInput, { target: { value: 'Test' } });
    fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Test Org' } });
    fireEvent.input(within(dialog).getByLabelText('Description'), {
      target: { value: 'Everything about the org' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('Key must be 2-32 lowercase letters, digits or hyphens');
    expect(keyInput.getAttribute('aria-invalid')).toBe('true');
    // The dialog stays open and focus lands on the first invalid field.
    expect(screen.getByRole('dialog', { name: 'New organization' })).toBeTruthy();
    expect(document.activeElement).toBe(keyInput);
    expect(postCalls(fetchMock)).toHaveLength(0);
  });

  it('suggests the slugified key while typing the name, sends one request and closes', async () => {
    const fetchMock = mockFetch(stubsFor({ 'POST /api/organizations': { body: createdOrg } }));
    renderApp('/t/acme/new-org');
    const dialog = await openOrgDialog();
    const keyInput = within(dialog).getByLabelText('Key') as HTMLInputElement;

    fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Test Org' } });
    expect(keyInput.value).toBe('test-org');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'New organization' })).toBeNull(),
    );

    const posts = postCalls(fetchMock);
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0]?.body)) as Record<string, unknown>;
    expect(body).toEqual({ key: 'test-org', name: 'Test Org' });
    expect(locationText()).toBe('/t/acme/o/test-org');
  });

  it('keeps a hand-typed key untouched and shows its format error instead', async () => {
    const fetchMock = mockFetch(stubsFor({}));
    renderApp('/t/acme/new-org');
    const dialog = await openOrgDialog();
    const keyInput = within(dialog).getByLabelText('Key') as HTMLInputElement;

    fireEvent.input(keyInput, { target: { value: 'Org-7' } });
    fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Test Org' } });
    // A key edited by hand is never silently changed by the name suggestion.
    expect(keyInput.value).toBe('Org-7');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('Key must be 2-32 lowercase letters, digits or hyphens');
    expect(postCalls(fetchMock)).toHaveLength(0);
  });

  it('maps a 409 key_taken onto the key field error', async () => {
    mockFetch(
      stubsFor({
        'POST /api/organizations': {
          status: 409,
          body: { error: { code: 'key_taken', message: 'The key is already taken.' } },
        },
      }),
    );
    renderApp('/t/acme/new-org');
    const dialog = await openOrgDialog();
    const keyInput = within(dialog).getByLabelText('Key');

    fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Test Org' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('Key already exists');
    expect(keyInput.getAttribute('aria-invalid')).toBe('true');
    // The verdict belongs to the field, not to the dialog line above the buttons.
    expect(dialog.querySelector('.dialog__error')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'New organization' })).toBeTruthy();
  });

  it('shows the network failure message above the buttons', async () => {
    mockFetch(stubsFor({ 'POST /api/organizations': { networkError: true, body: null } }));
    renderApp('/t/acme/new-org');
    const dialog = await openOrgDialog();

    fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Test Org' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(dialog.querySelector('.dialog__error')).not.toBeNull());
    expect(dialog.querySelector('.dialog__error')?.textContent).toBe(
      'The server could not be reached. Check your connection and try again.',
    );
    expect(screen.getByRole('dialog', { name: 'New organization' })).toBeTruthy();
  });

  it('keeps the submit busy and disabled while the request runs', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const fetchMock = mockFetch(
      stubsFor({ 'POST /api/organizations': { body: createdOrg, holdUntil: gate } }),
    );
    renderApp('/t/acme/new-org');
    const dialog = await openOrgDialog();

    fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'Test Org' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    const busy = await within(dialog).findByRole('button', { name: 'Creating…' });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    // Clicking again while pending cannot send a second request.
    fireEvent.click(busy);
    expect(postCalls(fetchMock)).toHaveLength(1);

    release();
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'New organization' })).toBeNull(),
    );
    expect(postCalls(fetchMock)).toHaveLength(1);
  });
});
