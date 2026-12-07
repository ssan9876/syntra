import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { GovernDormancyTab } from './GovernDormancyTab.js';

const granted = new Set<string>(['govern.manage', 'govern.read']);
vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const settings = {
  dormancyEnabled: true,
  dormantAfterDays: 90,
  unusedAssignmentAfterDays: 90,
  dormancyNewAccountDays: 30,
  dormancyExcludeServiceAccounts: true,
  dormancyExcludeBreakGlass: true,
  dormancyExcludedGroupIds: [],
  lastUseTrackedSince: '2026-01-01T00:00:00.000Z',
  lastUseBackfillDoneAt: '2026-01-02T00:00:00.000Z',
};

const dormant = {
  id: 'f-1',
  severity: 'high',
  detail: {
    name: 'Jane Doe',
    login: 'jdoe',
    lastUseStatus: 'used',
    lastUsedAt: '2026-06-01T00:00:00.000Z',
    idleDays: 120,
  },
};

let requests: { url: string; method: string; body: unknown }[];

beforeEach(() => {
  granted.clear();
  granted.add('govern.manage').add('govern.read');
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (method === 'PATCH') return new Response(null, { status: 204 });
      if (method === 'POST') return new Response(JSON.stringify({ enqueued: true }), { status: 202 });
      if (url.includes('/govern/settings')) return new Response(JSON.stringify(settings), { status: 200 });
      if (url.includes('kind=dormant_account')) {
        return new Response(JSON.stringify({ findings: [dormant] }), { status: 200 });
      }
      return new Response(JSON.stringify({ findings: [] }), { status: 200 });
    }),
  );
});

const renderTab = () =>
  render(
    <MemoryRouter>
      <GovernDormancyTab />
    </MemoryRouter>,
  );

describe('GovernDormancyTab', () => {
  it('lists dormant accounts and links to a review scoped to them', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByText('Jane Doe')).toBeInTheDocument());
    expect(screen.getByText('jdoe')).toBeInTheDocument();
    expect(screen.getByText('No unused assignments')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Start a review' })).toHaveAttribute(
      'href',
      '/admin/govern/campaigns/new?dormant=1',
    );
  });

  it('saves the policy, with unused assignments turned off', async () => {
    renderTab();
    const unused = await screen.findByLabelText('Report unused application assignments');
    await userEvent.click(unused);
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    await waitFor(() => expect(requests.some((r) => r.method === 'PATCH')).toBe(true));
    expect(requests.find((r) => r.method === 'PATCH')!.body).toMatchObject({
      dormancyEnabled: true,
      dormantAfterDays: 90,
      unusedAssignmentAfterDays: null,
      dormancyExcludedGroupIds: [],
    });
  });

  it('refuses zero days before sending anything', async () => {
    renderTab();
    const field = await screen.findByLabelText('Days without a sign-in');
    await userEvent.clear(field);
    await userEvent.type(field, '0');
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    expect(await screen.findByText('Enter a whole number of days from 1 to 3650.')).toBeInTheDocument();
    expect(requests.some((r) => r.method === 'PATCH')).toBe(false);
  });

  it('shows no controls to a reader without govern.manage', async () => {
    granted.delete('govern.manage');
    renderTab();
    await waitFor(() => expect(screen.getByText('Jane Doe')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Save policy' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument();
  });
});
