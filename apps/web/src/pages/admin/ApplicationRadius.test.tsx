import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ToastProvider } from '@syntra/ui';
import { ApplicationRadius } from './ApplicationRadius.js';

const granted = new Set<string>(['access.manage']);

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const APP = '00000000-0000-4000-8000-0000000000aa';
const BASE = `/api/admin/applications/${APP}/radius`;
const CLIENT = {
  id: '00000000-0000-4000-8000-0000000000c1',
  name: 'vpn-gw',
  address: '192.0.2.10/32',
  createdAt: '2026-12-06T10:00:00.000Z',
  secretSetAt: '2026-12-06T10:00:00.000Z',
};
const SECRET = 'test-shared-secret';

let config: Record<string, unknown>;
let calls: { url: string; method: string; body: unknown }[];

beforeEach(() => {
  vi.restoreAllMocks();
  granted.clear();
  granted.add('access.manage');
  calls = [];
  config = { applicationId: APP, primaryPasswordAllowed: false, totpRequired: false, replyAttributes: [], clients: [CLIENT] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    if (url === '/api/admin/groups') return json({ groups: [{ id: '00000000-0000-4000-8000-0000000000a1', name: 'VPN admins' }] });
    if (url === BASE && method === 'GET') return json(config);
    if (url === BASE && method === 'PUT') return json({ ...config, ...(calls.at(-1)!.body as object) });
    if (url === `${BASE}/clients` && method === 'POST') {
      return json({ client: { ...CLIENT, id: '00000000-0000-4000-8000-0000000000c2', name: 'wifi' }, secret: SECRET }, 201);
    }
    return Promise.reject(new Error(`unmocked fetch: ${method} ${url}`));
  }) as never);
});

const renderPanel = () =>
  render(
    <ToastProvider>
      <ApplicationRadius applicationId={APP} />
    </ToastProvider>,
  );

describe('ApplicationRadius', () => {
  it('lists the clients with their address range', async () => {
    renderPanel();
    const table = await screen.findByRole('table', { name: 'Clients' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('vpn-gw');
    expect(rows[0]).toHaveTextContent('192.0.2.10/32');
    expect(within(rows[0]!).getByRole('button', { name: 'Replace secret' })).toBeInTheDocument();
  });

  it('shows a new client’s shared secret once', async () => {
    renderPanel();
    await screen.findByRole('table', { name: 'Clients' });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'wifi' } });
    fireEvent.change(screen.getByLabelText('Address or range'), { target: { value: '10.0.0.0/24' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add client' }));
    expect(await screen.findByText('Shared secret for wifi')).toBeInTheDocument();
    expect(screen.getByText(SECRET)).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ name: 'wifi', address: '10.0.0.0/24' });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText(SECRET)).not.toBeInTheDocument();
  });

  it('saves the authenticator-code step', async () => {
    renderPanel();
    fireEvent.click(await screen.findByLabelText('Ask for an authenticator code'));
    fireEvent.click(screen.getByRole('button', { name: 'Save RADIUS settings' }));
    await screen.findByText('RADIUS settings saved');
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ primaryPasswordAllowed: false, totpRequired: true, replyAttributes: [] });
  });

  it('offers no changes without access.manage', async () => {
    granted.clear();
    renderPanel();
    await screen.findByRole('table', { name: 'Clients' });
    expect(screen.queryByRole('button', { name: 'Add client' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save RADIUS settings' })).not.toBeInTheDocument();
  });
});
