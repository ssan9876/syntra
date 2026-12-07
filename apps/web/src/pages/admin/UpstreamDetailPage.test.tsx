import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { UpstreamDetailPage, type UpstreamDetail } from './UpstreamDetailPage.js';

const granted = new Set<string>();

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });

const ID = '00000000-0000-4000-8000-0000000000a1';
const FINANCE = '00000000-0000-4000-8000-0000000000f1';
const UNIT = '00000000-0000-4000-8000-0000000000c1';

const detail = (over: Partial<UpstreamDetail> = {}): UpstreamDetail => ({
  id: ID,
  slug: 'entra',
  name: 'Entra ID',
  protocol: 'oidc',
  enabled: true,
  issuerUrl: 'https://login.example.test/v2.0',
  clientId: 'syntra',
  scopes: ['openid', 'profile', 'email'],
  idpEntityId: null,
  ssoUrl: null,
  idpSloUrl: null,
  ssoBinding: 'HTTP-Redirect',
  idpCertificates: [],
  wantAssertionsSigned: true,
  loginAttribute: 'preferred_username',
  emailAttribute: 'email',
  displayNameAttribute: 'name',
  groupsAttribute: 'groups',
  createUsers: false,
  allowLoginAdoption: false,
  refreshOnLogin: true,
  defaultOrgUnitId: UNIT,
  hasClientSecret: true,
  linkCount: 4,
  membershipCount: 2,
  routingRules: [{ id: 'r-1', name: 'Staff via Entra', enabled: true }],
  verifiedEmailDomains: ['acme.test'],
  serviceProvider: { redirectUri: 'https://acme.example.test/federation/oidc/callback' },
  ...over,
});

let calls: Array<{ method: string; url: string; body: unknown }>;
let mappings: Array<{ id: string; value: string; groupId: string; groupName: string; groupStatus: string }>;
let current: UpstreamDetail;

beforeEach(() => {
  vi.restoreAllMocks();
  granted.clear();
  granted.add('access.read');
  granted.add('access.manage');
  calls = [];
  current = detail();
  mappings = [{ id: 'm-1', value: 'finance-team', groupId: FINANCE, groupName: 'Finance', groupStatus: 'active' }];
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (url === `/api/admin/upstreams/${ID}` && method === 'GET') return Promise.resolve(json(current));
    if (url === `/api/admin/upstreams/${ID}/group-mappings` && method === 'GET') {
      return Promise.resolve(json({ mappings }));
    }
    if (url === `/api/admin/upstreams/${ID}/group-mappings` && method === 'PUT') {
      mappings = mappings.filter((m) => body.mappings.some((b: { value: string }) => b.value === m.value));
      return Promise.resolve(json({ mappings, added: 0, removed: 1, membershipsRemoved: 2 }));
    }
    if (url === '/api/admin/upstreams' && method === 'POST') {
      return Promise.resolve(json({ ...detail(), ...body, id: ID }, 201));
    }
    if (url === `/api/admin/upstreams/${ID}/test` && method === 'POST') {
      return Promise.resolve(
        json({
          ok: false,
          checks: [
            { check: 'discovery', status: 'ok', message: null },
            { check: 'signing_algorithm', status: 'failed', message: 'HS256' },
          ],
          discovered: {
            issuer: 'https://login.example.test/v2.0',
            authorizationEndpoint: null,
            tokenEndpoint: null,
            userinfoEndpoint: null,
            jwksUri: null,
          },
          certificates: [],
        }),
      );
    }
    return Promise.reject(new Error(`unmocked fetch: ${method} ${url}`));
  }) as never);
});

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/identity-providers/new" element={<UpstreamDetailPage />} />
        <Route path="/admin/identity-providers/:id" element={<UpstreamDetailPage />} />
        <Route path="/admin/identity-providers" element={<p>list page</p>} />
      </Routes>
    </MemoryRouter>,
  );

describe('UpstreamDetailPage', () => {
  it('shows what hangs off the provider and the address to give it', async () => {
    renderAt(`/admin/identity-providers/${ID}`);
    expect(await screen.findByRole('heading', { name: 'Entra ID' })).toBeVisible();
    expect(screen.getByText('Staff via Entra')).toBeVisible();
    expect(screen.getByText('https://acme.example.test/federation/oidc/callback')).toBeVisible();
    // The secret is never filled in; the box says one is stored.
    expect(screen.getByLabelText('Client secret')).toHaveValue('');
    expect(screen.getByLabelText('Client secret')).toHaveAttribute(
      'placeholder',
      'Stored. Type a new one to replace it.',
    );
  });

  it('names the verified domains when just-in-time accounts are turned on, and saves the whole record', async () => {
    renderAt(`/admin/identity-providers/${ID}`);
    const box = await screen.findByLabelText('Create an account at first sign-in');
    expect(box).not.toBeChecked();
    expect(screen.queryByText('Only for email addresses in acme.test.')).toBeNull();

    await userEvent.click(box);
    expect(screen.getByText('Only for email addresses in acme.test.')).toBeVisible();
    expect(screen.getByText('Unsaved changes')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Save identity provider' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url === '/api/admin/upstreams')).toBe(true));
    const sent = calls.find((c) => c.method === 'POST' && c.url === '/api/admin/upstreams')!.body as Record<string, unknown>;
    expect(sent).toMatchObject({
      slug: 'entra',
      protocol: 'oidc',
      createUsers: true,
      allowLoginAdoption: false,
      scopes: ['openid', 'profile', 'email'],
      groupsAttribute: 'groups',
      // No control for it on this page; it goes back as it came.
      defaultOrgUnitId: UNIT,
    });
    // Left empty: the stored secret is kept.
    expect(sent).not.toHaveProperty('clientSecret');
  });

  it('says no account is created while no email domain is verified', async () => {
    current = detail({ verifiedEmailDomains: [], createUsers: true });
    renderAt(`/admin/identity-providers/${ID}`);
    expect(
      await screen.findByText('No email domain is verified. No account is created until one is.'),
    ).toBeVisible();
  });

  it('warns while linking existing accounts is on', async () => {
    renderAt(`/admin/identity-providers/${ID}`);
    await userEvent.click(await screen.findByLabelText('Link an existing account with the same login'));
    expect(screen.getByText(/can sign in to any existing account with that login/)).toBeVisible();
  });

  it('shows each check of a test', async () => {
    renderAt(`/admin/identity-providers/${ID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('Test failed')).toBeVisible();
    expect(screen.getByText('Token signing algorithm')).toBeVisible();
    expect(screen.getByText('HS256')).toBeVisible();
  });

  it('saves the group mapping as a set and says how many memberships went', async () => {
    renderAt(`/admin/identity-providers/${ID}`);
    expect(await screen.findByDisplayValue('finance-team')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Remove finance-team' }));
    expect(screen.getByText('No groups mapped')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Save group mapping' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ mappings: [] });
  });

  it('refuses to save a mapping row with no group chosen', async () => {
    renderAt(`/admin/identity-providers/${ID}`);
    await screen.findByDisplayValue('finance-team');
    await userEvent.click(screen.getByRole('button', { name: 'Add mapping' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save group mapping' }));
    expect(
      await screen.findByText('Enter a group from the provider and choose a Syntra group.'),
    ).toBeVisible();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('deletes with the counts that were shown', async () => {
    const fetch = vi.mocked(globalThis.fetch);
    const base = fetch.getMockImplementation()!;
    fetch.mockImplementation(((input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'DELETE' ? Promise.resolve(json(null, 204)) : base(input, init)) as never);
    renderAt(`/admin/identity-providers/${ID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(
      screen.getByText('Account links removed: 4. Group memberships removed: 2. The accounts stay.'),
    ).toBeVisible();
    await userEvent.type(screen.getByLabelText('Type entra to confirm'), 'entra');
    await userEvent.click(screen.getByRole('button', { name: 'Delete identity provider' }));
    expect(await screen.findByText('list page')).toBeVisible();
    expect(fetch.mock.calls.some(([url, init]) =>
      init?.method === 'DELETE' && String(url) === `/api/admin/upstreams/${ID}?ackLinks=4&ackMemberships=2`,
    )).toBe(true);
  });

  it('creates a SAML provider, with the slug taken from the name', async () => {
    renderAt('/admin/identity-providers/new');
    await userEvent.type(await screen.findByLabelText('Name'), 'Corp ADFS');
    expect(screen.getByLabelText('Slug')).toHaveValue('corp-adfs');
    await userEvent.selectOptions(screen.getByLabelText('Protocol'), 'saml');
    await userEvent.type(screen.getByLabelText('Sign-in URL'), 'https://adfs.example.test/adfs/ls');
    await userEvent.click(screen.getByRole('button', { name: 'Save identity provider' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({
      slug: 'corp-adfs',
      name: 'Corp ADFS',
      protocol: 'saml',
      ssoUrl: 'https://adfs.example.test/adfs/ls',
      createUsers: false,
      allowLoginAdoption: false,
      wantAssertionsSigned: true,
      defaultOrgUnitId: null,
    });
  });

  it('is read-only for a reader', async () => {
    granted.delete('access.manage');
    renderAt(`/admin/identity-providers/${ID}`);
    expect(await screen.findByLabelText('Issuer URL')).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Save identity provider' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    const mapping = await screen.findByText('Group mapping');
    expect(within(mapping.closest('section') ?? document.body).getByRole('link', { name: 'Finance' })).toBeVisible();
  });
});
