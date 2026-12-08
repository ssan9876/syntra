import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@syntra/ui';
import { SignInRoutingRules, type RoutingRule } from './SignInRoutingRules.js';

const granted = new Set<string>();

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const ENTRA = '11111111-1111-4111-8111-111111111111';
const ADFS = '22222222-2222-4222-8222-222222222222';
const UPSTREAMS = [
  { id: ENTRA, name: 'Entra ID', enabled: true },
  { id: ADFS, name: 'ADFS', enabled: false },
];

const route = (over: Partial<RoutingRule>): RoutingRule => ({
  id: 'r-1',
  name: 'Staff',
  enabled: true,
  position: 2,
  upstreamIdpId: ENTRA,
  applicationIds: [],
  loginDomains: ['contoso.com'],
  ipRanges: [],
  daysOfWeek: [],
  startMinute: null,
  endMinute: null,
  timezone: null,
  ...over,
});

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
  });

interface Sent {
  method: string;
  url: string;
  body: unknown;
}

function mockApi(routes: RoutingRule[], write: (call: Sent) => Response = () => json({})) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      const call = { method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      sent.push(call);
      return Promise.resolve(write(call));
    }
    if (url === '/api/admin/applications') {
      return Promise.resolve(
        json({ applications: [{ id: 'app-1', name: 'Payroll' }, { id: 'app-2', name: 'Wiki' }] }),
      );
    }
    return Promise.resolve(
      json({
        fallback: { outcome: 'allow', factorType: null },
        rules: [{ id: 'a-1' }, { id: 'a-2' }],
        routes,
        negotiate: [{ id: 'k-1' }],
      }),
    );
  });
  return sent;
}

const renderPanel = () =>
  render(
    <MemoryRouter>
      <ToastProvider>
        <SignInRoutingRules upstreams={UPSTREAMS} />
      </ToastProvider>
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.restoreAllMocks();
  granted.clear();
  granted.add('policy.read');
  granted.add('policy.manage');
});

describe('SignInRoutingRules', () => {
  it('shows nothing without policy.read, and asks the API for nothing', () => {
    granted.clear();
    const fetch = vi.spyOn(globalThis, 'fetch');
    renderPanel();
    expect(screen.queryByText('Sign-in routing')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('lists the rules in order with their provider and conditions', async () => {
    mockApi([
      route({}),
      route({ id: 'r-2', name: 'Office', upstreamIdpId: ADFS, loginDomains: [], ipRanges: ['203.0.113.0/24'], enabled: false }),
      route({ id: 'r-3', name: 'Rest', loginDomains: [], applicationIds: ['x', 'y'] }),
    ]);
    renderPanel();
    const rows = await screen.findAllByRole('listitem');
    expect(within(rows[0]!).getByText('Staff')).toBeVisible();
    expect(within(rows[0]!).getByText('to Entra ID')).toBeVisible();
    expect(within(rows[0]!).getByText('Logins ending in @contoso.com')).toBeVisible();
    expect(within(rows[1]!).getByText('to ADFS')).toBeVisible();
    expect(within(rows[1]!).getByText('From 203.0.113.0/24')).toBeVisible();
    expect(within(rows[1]!).getByText('Disabled')).toBeVisible();
    expect(within(rows[2]!).getByText('2 applications')).toBeVisible();
  });

  it('offers no controls to a reader', async () => {
    granted.delete('policy.manage');
    mockApi([route({})]);
    renderPanel();
    expect(await screen.findByText('Staff')).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says there are none', async () => {
    mockApi([]);
    renderPanel();
    expect(await screen.findByText('No routing rules yet')).toBeVisible();
  });

  it('creates a rule as a federate policy rule', async () => {
    const sent = mockApi([]);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add rule' }));
    await userEvent.type(screen.getByLabelText(/^Name/), 'Staff');
    await userEvent.selectOptions(screen.getByLabelText('Identity provider'), ENTRA);
    await userEvent.type(screen.getByLabelText('Login domains'), '@Contoso.com, fabrikam.com');
    await userEvent.type(screen.getByLabelText('Source addresses'), '203.0.113.0/24');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'POST',
      url: '/api/admin/policy/rules',
      body: {
        name: 'Staff',
        enabled: true,
        outcome: 'federate',
        upstreamIdpId: ENTRA,
        loginDomains: ['contoso.com', 'fabrikam.com'],
        ipRanges: ['203.0.113.0/24'],
        applicationIds: [],
        daysOfWeek: [],
        startMinute: null,
        endMinute: null,
        timezone: null,
      },
    });
    expect(await screen.findByText('Rule "Staff" saved')).toBeVisible();
  });

  it('refuses a missing name, a missing provider and a bad domain before asking the API', async () => {
    const sent = mockApi([]);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add rule' }));
    await userEvent.type(screen.getByLabelText('Login domains'), 'contoso');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    expect(screen.getAllByText(/Enter a name\./).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Choose an identity provider\./).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/"contoso" is not a domain\. Use the form contoso\.com\./).length).toBeGreaterThan(0);
    expect(sent).toEqual([]);
  });

  it('warns that a rule without conditions takes every sign-in, and that a provider is disabled', async () => {
    mockApi([]);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add rule' }));
    await userEvent.selectOptions(screen.getByLabelText('Identity provider'), ADFS);
    expect(screen.getByText('No conditions: every sign-in goes to ADFS.')).toBeVisible();
    expect(screen.getByText('ADFS is disabled. Sign-ins this rule matches are refused.')).toBeVisible();
    await userEvent.type(screen.getByLabelText('Login domains'), 'contoso.com');
    expect(screen.queryByText('No conditions: every sign-in goes to ADFS.')).toBeNull();
  });

  it('sets applications, days, hours and a timezone', async () => {
    granted.add('access.read');
    const sent = mockApi([]);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add rule' }));
    await userEvent.type(screen.getByLabelText(/^Name/), 'Payroll office hours');
    await userEvent.selectOptions(screen.getByLabelText('Identity provider'), ENTRA);
    await userEvent.click(await screen.findByLabelText('Payroll'));
    expect(screen.queryByText('No conditions: every sign-in goes to Entra ID.')).toBeNull();
    await userEvent.click(screen.getByLabelText('Friday'));
    await userEvent.click(screen.getByLabelText('Monday'));
    await userEvent.type(screen.getByLabelText('From'), '08:30');
    await userEvent.type(screen.getByLabelText('Until'), '17:00');
    await userEvent.type(screen.getByLabelText('Timezone'), 'Europe/Amsterdam');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({
      applicationIds: ['app-1'],
      daysOfWeek: [1, 5],
      startMinute: 510,
      endMinute: 1020,
      timezone: 'Europe/Amsterdam',
    });
  });

  it('refuses half a time window and an unknown timezone before asking the API', async () => {
    const sent = mockApi([]);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add rule' }));
    await userEvent.type(screen.getByLabelText(/^Name/), 'Staff');
    await userEvent.selectOptions(screen.getByLabelText('Identity provider'), ENTRA);
    await userEvent.type(screen.getByLabelText('From'), '08:30');
    await userEvent.type(screen.getByLabelText('Timezone'), 'Mars/Olympus');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    expect(screen.getAllByText(/Enter both a start and an end time\./).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/"Mars\/Olympus" is not a timezone\. Use the form Europe\/Amsterdam\./).length).toBeGreaterThan(0);
    expect(sent).toEqual([]);
  });

  it('names the applications and days of a rule, and clears them from the form', async () => {
    granted.add('access.read');
    const sent = mockApi([
      route({ loginDomains: [], applicationIds: ['app-2'], daysOfWeek: [0, 6], startMinute: 0, endMinute: 360, timezone: 'UTC' }),
    ]);
    renderPanel();
    expect(await screen.findByText('For Wiki · Saturday, Sunday · 00:00 to 06:00 UTC')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Edit rule "Staff"' }));
    expect(screen.getByLabelText('Wiki')).toBeChecked();
    expect(screen.getByLabelText('From')).toHaveValue('00:00');
    await userEvent.click(screen.getByLabelText('Wiki'));
    await userEvent.click(screen.getByLabelText('Saturday'));
    await userEvent.click(screen.getByLabelText('Sunday'));
    await userEvent.clear(screen.getByLabelText('From'));
    await userEvent.clear(screen.getByLabelText('Until'));
    expect(screen.getByText('No conditions: every sign-in goes to Entra ID.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({
      applicationIds: [], daysOfWeek: [], startMinute: null, endMinute: null, timezone: null,
    });
  });

  it('edits a rule and keeps applications it cannot list', async () => {
    const sent = mockApi([
      route({ applicationIds: ['app-1'], daysOfWeek: [1, 2], startMinute: 480, endMinute: 1020, timezone: 'Europe/Amsterdam' }),
    ]);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit rule "Staff"' }));
    expect(screen.getByText('1 application that is not in this list is kept.')).toBeVisible();
    const name = screen.getByLabelText(/^Name/);
    await userEvent.clear(name);
    await userEvent.type(name, 'Staff NL');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: 'PUT',
      url: '/api/admin/policy/rules/r-1',
      body: {
        name: 'Staff NL',
        outcome: 'federate',
        upstreamIdpId: ENTRA,
        loginDomains: ['contoso.com'],
        applicationIds: ['app-1'],
        daysOfWeek: [1, 2],
        startMinute: 480,
        endMinute: 1020,
        timezone: 'Europe/Amsterdam',
      },
    });
  });

  it('shows what the API refused and keeps the form open', async () => {
    mockApi([], () =>
      json(
        { type: 'about:blank/invalid-policy-rule', title: 'Invalid policy rule', status: 400, detail: 'Invalid IP address or CIDR in ipRanges: nope' },
        400,
      ),
    );
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Add rule' }));
    await userEvent.type(screen.getByLabelText(/^Name/), 'Staff');
    await userEvent.selectOptions(screen.getByLabelText('Identity provider'), ENTRA);
    await userEvent.type(screen.getByLabelText('Source addresses'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    expect(await screen.findByText('Invalid IP address or CIDR in ipRanges: nope')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeVisible();
  });

  it('disables a rule by saving it whole with enabled off', async () => {
    const sent = mockApi([route({ ipRanges: ['198.51.100.7'] })]);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Disable rule "Staff"' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: 'PUT',
      url: '/api/admin/policy/rules/r-1',
      body: { name: 'Staff', enabled: false, outcome: 'federate', upstreamIdpId: ENTRA, loginDomains: ['contoso.com'], ipRanges: ['198.51.100.7'] },
    });
  });

  it('moves a rule among the routing rules and leaves the other rules in their order', async () => {
    const sent = mockApi([route({}), route({ id: 'r-2', name: 'Office' })]);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Move rule "Office" up' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'PUT',
      url: '/api/admin/policy/rules/order',
      body: { ruleIds: ['a-1', 'a-2', 'r-2', 'r-1', 'k-1'] },
    });
    // The first rule has nowhere to go up, the last nowhere to go down.
    expect(screen.queryByRole('button', { name: 'Move rule "Staff" up' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Move rule "Office" down' })).toBeNull();
  });

  it('removes a rule, and names it when that fails', async () => {
    let fail = true;
    const sent = mockApi([route({})], () => {
      if (fail) throw new TypeError('network down');
      return json(null, 204);
    });
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Remove rule "Staff"' }));
    expect(await screen.findByText(/Rule "Staff" not removed\. Try again\./)).toBeVisible();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Remove rule "Staff"' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: 'DELETE', url: '/api/admin/policy/rules/r-1' });
  });
});
