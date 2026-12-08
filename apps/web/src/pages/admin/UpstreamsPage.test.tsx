import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { UpstreamsPage } from './UpstreamsPage.js';

const granted = new Set<string>();

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });

const renderPage = () =>
  render(
    <MemoryRouter>
      <UpstreamsPage />
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.restoreAllMocks();
  granted.clear();
});

describe('UpstreamsPage', () => {
  it('lists each provider with its protocol, state and whether it creates accounts', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json({
        upstreams: [
          { id: 'u-1', slug: 'entra', name: 'Entra ID', protocol: 'oidc', enabled: true, createUsers: true },
          { id: 'u-2', slug: 'adfs', name: 'ADFS', protocol: 'saml', enabled: false, createUsers: false },
        ],
      }),
    );
    renderPage();
    expect(await screen.findByRole('link', { name: 'Entra ID' })).toHaveAttribute(
      'href',
      '/admin/identity-providers/u-1',
    );
    expect(screen.getByText('OpenID Connect')).toBeVisible();
    expect(screen.getByText('SAML')).toBeVisible();
    expect(screen.getByText('Created at first sign-in')).toBeVisible();
    expect(screen.getByText('Disabled')).toBeVisible();
    // A reader is not offered the add button.
    expect(screen.queryByRole('link', { name: 'Add identity provider' })).toBeNull();
  });

  it('shows the sign-in routing rules to a reader of the policy', async () => {
    granted.add('policy.read');
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        json({
          upstreams: [{ id: 'u-1', slug: 'entra', name: 'Entra ID', protocol: 'oidc', enabled: true, createUsers: false }],
          rules: [],
          routes: [],
        }),
      ),
    );
    renderPage();
    expect(await screen.findByText('Sign-in routing')).toBeVisible();
    expect(await screen.findByText('No routing rules yet')).toBeVisible();
  });

  it('offers to add one when there are none and the reader may manage access', async () => {
    granted.add('access.manage');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ upstreams: [] }));
    renderPage();
    expect(await screen.findByText('No identity providers yet')).toBeVisible();
    expect(screen.getAllByRole('link', { name: 'Add identity provider' })[0]).toHaveAttribute(
      'href',
      '/admin/identity-providers/new',
    );
  });
});
