import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AccountAppPasswords } from './AccountAppPasswords.js';

const granted = new Set<string>(['token.manage']);

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  }) as never;

const BASE = '/api/admin/users/u-1/app-passwords';
const APP = '00000000-0000-4000-8000-0000000000aa';
const row = (over: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000001',
  name: 'NAS at home',
  applicationId: APP,
  applicationName: 'Synology',
  createdAt: '2026-12-01T10:00:00.000Z',
  lastUsedAt: '2026-12-03T10:00:00.000Z',
  expiresAt: '2027-03-01T00:00:00.000Z',
  revokedAt: null,
  ...over,
});

let rows: ReturnType<typeof row>[];
let deleted: string[];

beforeEach(() => {
  vi.restoreAllMocks();
  rows = [row()];
  deleted = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === BASE && method === 'GET') return Promise.resolve(json({ appPasswords: rows }));
    if (url === '/api/admin/applications') {
      return Promise.resolve(json({ applications: [{ id: APP, name: 'Synology', type: 'ldap', status: 'active' }] }));
    }
    if (url === BASE && method === 'POST') {
      return Promise.resolve(
        json({ type: 'https://syntra.dev/problems/step-up-required', title: 'Confirm it is you first', status: 403, detail: 'Creating an app password needs a console session from the last 10 minutes. Elevate again, then retry.' }, 403),
      );
    }
    if (url.startsWith(`${BASE}/`) && method === 'DELETE') {
      deleted.push(url.slice(BASE.length + 1));
      rows = [row({ revokedAt: '2026-12-04T10:00:00.000Z' })];
      return Promise.resolve(json(null, 204));
    }
    return Promise.reject(new Error(`unmocked fetch: ${method} ${url}`));
  }) as never);
});

const renderPanel = (service: boolean) =>
  render(
    <MemoryRouter>
      <AccountAppPasswords userId="u-1" service={service} />
    </MemoryRouter>,
  );

describe("AccountAppPasswords: a person's", () => {
  it('lists name, created, last used and expiry, with Revoke and no create form', async () => {
    renderPanel(false);
    expect(await screen.findByText(/NAS at home · Synology/)).toBeInTheDocument();
    expect(screen.getByText(/Created/)).toBeInTheDocument();
    expect(screen.getByText(/Last used/)).toBeInTheDocument();
    expect(screen.getByText(/Expires/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create app password' })).not.toBeInTheDocument();
  });

  it('shows Expired for one past its expiry', async () => {
    rows = [row({ expiresAt: '2026-01-15T12:00:00.000Z' })];
    renderPanel(false);
    const item = (await screen.findByText(/NAS at home · Synology/)).closest('li')!;
    expect(item).toHaveTextContent(/Expired .*2026/);
    expect(item).not.toHaveTextContent(/Expires/);
  });

  it('revokes one', async () => {
    renderPanel(false);
    await screen.findByText(/NAS at home/);
    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Revoked')).toBeInTheDocument();
    expect(deleted).toEqual([row().id]);
  });

  it('shows no Revoke without token.manage', async () => {
    granted.delete('token.manage');
    try {
      renderPanel(false);
      await screen.findByText(/NAS at home/);
      expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
    } finally {
      granted.add('token.manage');
    }
  });
});

describe("AccountAppPasswords: a service account's", () => {
  it('offers Confirm it is you when creating one needs a fresh elevation', async () => {
    renderPanel(true);
    await screen.findByText(/NAS at home/);
    await userEvent.type(screen.getByLabelText('Name'), 'Jenkins');
    await userEvent.click(screen.getByRole('button', { name: 'Create app password' }));
    expect(await screen.findByRole('button', { name: 'Confirm it is you' })).toBeInTheDocument();
  });
});
