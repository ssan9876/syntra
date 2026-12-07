import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../../session/api.js';
import { AppPasswordsPanel } from './AppPasswordsPanel.js';

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  }) as never;

const BASE = '/api/portal/app-passwords';
const row = (over: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000001',
  name: 'NAS at home',
  applicationId: '00000000-0000-4000-8000-0000000000aa',
  applicationName: 'Synology',
  createdAt: '2026-12-01T10:00:00.000Z',
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
  ...over,
});

let rows: ReturnType<typeof row>[] = [];
let stepUpRequired = false;
let createdBindDn: string | null = 'uid=jane,ou=people,dc=acme,dc=syntra';
const posted: unknown[] = [];

beforeEach(() => {
  vi.restoreAllMocks();
  rows = [row()];
  posted.length = 0;
  stepUpRequired = false;
  createdBindDn = 'uid=jane,ou=people,dc=acme,dc=syntra';
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === BASE && method === 'GET') {
      return Promise.resolve(json({ appPasswords: rows, applications: [{ id: row().applicationId, name: 'Synology' }] }));
    }
    if (url === BASE && method === 'POST' && stepUpRequired) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ type: 'https://syntra.dev/problems/step-up-required', title: 'Confirm it is you first', status: 403 }),
          { status: 403, headers: { 'content-type': 'application/problem+json' } },
        ) as never,
      );
    }
    if (url === BASE && method === 'POST') {
      posted.push(JSON.parse(String(init?.body)));
      const created = row({ id: '00000000-0000-4000-8000-000000000002', name: 'Laptop' });
      rows = [created, ...rows];
      return Promise.resolve(
        json({ ...created, password: 'sap_ab12cd34_abcde-fghjk-mnpqr-stuvw-xyz12', bindDn: createdBindDn, userName: 'jane' }, 201),
      );
    }
    if (url === `${BASE}/${row().id}` && method === 'DELETE') {
      rows = [row({ revokedAt: '2026-12-02T10:00:00.000Z' })];
      return Promise.resolve(json(null, 204));
    }
    return Promise.reject(new Error(`unmocked fetch: ${method} ${url}`));
  }) as never);
});

const load = () => api<never>(BASE);

describe('AppPasswordsPanel', () => {
  it('lists app passwords with their application', async () => {
    render(<AppPasswordsPanel base={BASE} load={load} />);
    expect(await screen.findByText(/NAS at home · Synology/)).toBeInTheDocument();
    expect(screen.getByText(/Never used/)).toBeInTheDocument();
  });

  it('shows a new password and its bind DN once', async () => {
    render(<AppPasswordsPanel base={BASE} load={load} />);
    await screen.findByText(/NAS at home/);
    await userEvent.type(screen.getByLabelText('Name'), 'Laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Create app password' }));

    expect(await screen.findByText('Shown once. Copy it now.')).toBeInTheDocument();
    expect(screen.getByText('sap_ab12cd34_abcde-fghjk-mnpqr-stuvw-xyz12')).toBeInTheDocument();
    expect(screen.getByText('uid=jane,ou=people,dc=acme,dc=syntra')).toBeInTheDocument();
    expect(posted).toEqual([{ applicationId: row().applicationId, name: 'Laptop', expiresAt: null }]);

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('sap_ab12cd34_abcde-fghjk-mnpqr-stuvw-xyz12')).not.toBeInTheDocument();
  });

  it('shows the user name instead of a bind DN for a RADIUS application', async () => {
    createdBindDn = null;
    render(<AppPasswordsPanel base={BASE} load={load} />);
    await screen.findByText(/NAS at home/);
    await userEvent.type(screen.getByLabelText('Name'), 'Laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Create app password' }));
    expect(await screen.findByText('User name')).toBeInTheDocument();
    expect(screen.getByText('jane')).toBeInTheDocument();
    expect(screen.queryByText('Bind DN')).not.toBeInTheDocument();
  });

  it('offers Never, 30 days, 90 days and 1 year, and sends the expiry chosen', async () => {
    render(<AppPasswordsPanel base={BASE} load={load} />);
    await screen.findByText(/NAS at home/);
    const select = screen.getByLabelText('Expires');
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Never', 'In 30 days', 'In 90 days', 'In 1 year']);

    await userEvent.selectOptions(select, 'In 90 days');
    await userEvent.type(screen.getByLabelText('Name'), 'Laptop');
    const before = Date.now();
    await userEvent.click(screen.getByRole('button', { name: 'Create app password' }));
    await screen.findByText('Shown once. Copy it now.');
    const sent = Date.parse((posted[0] as { expiresAt: string }).expiresAt);
    expect(sent).toBeGreaterThanOrEqual(before + 90 * 86_400_000);
    expect(sent).toBeLessThanOrEqual(Date.now() + 90 * 86_400_000);
  });

  it('shows the expiry date, Expired once it is past, and No expiry without one', async () => {
    rows = [
      row({ name: 'Old NAS', expiresAt: '2026-01-15T12:00:00.000Z' }),
      row({ id: '00000000-0000-4000-8000-000000000003', name: 'New NAS', expiresAt: '2999-01-15T12:00:00.000Z' }),
      row({ id: '00000000-0000-4000-8000-000000000004', name: 'Printer' }),
    ];
    render(<AppPasswordsPanel base={BASE} load={load} />);
    const old = (await screen.findByText(/Old NAS · Synology/)).closest('li')!;
    expect(old).toHaveTextContent('Expired');
    expect(old).toHaveTextContent(/Expired .*2026/);
    expect(old).not.toHaveTextContent(/Expires/);

    const live = screen.getByText(/New NAS · Synology/).closest('li')!;
    expect(live).toHaveTextContent(/Expires .*2999/);
    expect(live).not.toHaveTextContent('Expired');

    expect(screen.getByText(/Printer · Synology/).closest('li')!).toHaveTextContent('No expiry');
  });

  it('revokes one', async () => {
    render(<AppPasswordsPanel base={BASE} load={load} />);
    await screen.findByText(/NAS at home/);
    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Revoked')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  });

  it('asks for a fresh sign-in when the server wants a step-up', async () => {
    stepUpRequired = true;
    render(<AppPasswordsPanel base={BASE} load={load} stepUpHref="/login?step_up=1&next=%2Fsecurity" />);
    await screen.findByText(/NAS at home/);
    await userEvent.type(screen.getByLabelText('Name'), 'Laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Create app password' }));
    expect(await screen.findByText('Sign in again with a second factor to create an app password.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', '/login?step_up=1&next=%2Fsecurity');
  });
});
