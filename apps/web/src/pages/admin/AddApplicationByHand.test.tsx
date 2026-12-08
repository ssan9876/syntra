import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AddApplicationByHand } from './AddApplicationByHand.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }) as never;

function mockApi(answer: (body: Record<string, unknown>) => Response) {
  const sent: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    if (url.includes('/claim-sets')) {
      return Promise.resolve(json({ sets: [{ id: 'set-1', name: 'Employee id', protocol: 'saml' }] }));
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push(body);
    return Promise.resolve(answer(body));
  });
  return sent;
}

const renderForm = (onCreated = vi.fn()) =>
  render(
    <MemoryRouter>
      <AddApplicationByHand onCancel={() => undefined} onCreated={onCreated} />
    </MemoryRouter>,
  );

afterEach(() => vi.restoreAllMocks());

describe('AddApplicationByHand', () => {
  it('sends a SAML application typed in, with a saved claim set', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const sent = mockApi(() => json({ applicationId: 'a1', slug: 'payroll', name: 'Payroll', protocol: 'saml' }, 201));
    renderForm(onCreated);

    await user.type(screen.getByLabelText(/^name$/i), 'Payroll');
    await user.selectOptions(screen.getByLabelText(/^sign-in$/i), 'saml');
    await user.selectOptions(screen.getByLabelText(/settings from/i), 'manual');
    await user.type(screen.getByLabelText(/^entity id$/i), 'https://payroll.example.test');
    await user.type(screen.getByLabelText(/acs urls/i), 'https://payroll.example.test/acs');
    await user.type(screen.getByLabelText(/signing certificate/i), '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----');
    await user.selectOptions(await screen.findByLabelText(/^claims$/i), 'set-1');
    await user.click(screen.getByRole('button', { name: /save application/i }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(sent[0]).toEqual({
      name: 'Payroll',
      protocol: 'saml',
      saml: {
        spEntityId: 'https://payroll.example.test',
        acsUrls: ['https://payroll.example.test/acs'],
        nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
        spCertificates: ['-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'],
        wantAuthnRequestsSigned: true,
      },
      claims: { kind: 'set', setId: 'set-1' },
    });
  });

  it('shows an OpenID Connect client secret once', async () => {
    const user = userEvent.setup();
    const sent = mockApi(() =>
      json({ applicationId: 'a2', slug: 'grafana', name: 'Grafana', protocol: 'oidc', clientId: 'grafana-1a2b', clientSecret: 's3cret' }, 201),
    );
    renderForm();

    await user.type(screen.getByLabelText(/^name$/i), 'Grafana');
    await user.selectOptions(screen.getByLabelText(/^sign-in$/i), 'oidc');
    await user.type(screen.getByLabelText(/launch url/i), 'https://grafana.example.test');
    await user.type(screen.getByLabelText(/redirect uris/i), 'https://grafana.example.test/login/generic_oauth');
    await user.click(screen.getByRole('button', { name: /save application/i }));

    expect(await screen.findByText('Shown once — copy it now.')).toBeInTheDocument();
    expect(screen.getByLabelText(/client secret/i)).toHaveValue('s3cret');
    expect(sent[0]).toMatchObject({
      protocol: 'oidc',
      oidc: { redirectUris: ['https://grafana.example.test/login/generic_oauth'], scopes: ['openid', 'profile', 'email'] },
      claims: { kind: 'standard' },
    });
  });

  it('adds an SSH application without a launch URL, then saves its default settings', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const urls: string[] = [];
    const sent = mockApi((body) => (body.type === 'ssh' ? json({ id: 'a-ssh' }, 201) : json({}, 200)));
    const fetchSpy = vi.mocked(globalThis.fetch);
    renderForm(onCreated);

    await user.type(screen.getByLabelText(/^name$/i), 'Web servers');
    await user.selectOptions(screen.getByLabelText(/^sign-in$/i), 'ssh');
    expect(screen.queryByLabelText(/launch url/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save application/i }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    for (const [input] of fetchSpy.mock.calls) urls.push(String(input));
    expect(sent[0]).toEqual({ name: 'Web servers', slug: 'web-servers', type: 'ssh' });
    expect(urls).toContain('/api/admin/applications/a-ssh/ssh');
  });

  it('marks the field the server refused', async () => {
    const user = userEvent.setup();
    mockApi(() =>
      json(
        {
          type: 'about:blank',
          title: 'Slug already in use',
          status: 409,
          errors: [{ path: 'slug', message: 'Slug wiki is already in use.' }],
        },
        409,
      ),
    );
    renderForm();

    await user.type(screen.getByLabelText(/^name$/i), 'Wiki');
    await user.type(screen.getByLabelText(/^slug$/i), 'wiki');
    await user.type(screen.getByLabelText(/launch url/i), 'https://wiki.example.test');
    await user.click(screen.getByRole('button', { name: /save application/i }));

    expect(await screen.findAllByText('Slug wiki is already in use.')).not.toHaveLength(0);
  });

  it('a Proxy application: the tile, then its proxy settings, then the secret and configuration', async () => {
    const user = userEvent.setup();
    const calls: { url: string; method: string; body: unknown }[] = [];
    const prefix = '/api/forward-auth/t-1/a-1';
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes('/claim-sets')) return Promise.resolve(json({ sets: [] }));
      calls.push({ url, method: init?.method ?? 'GET', body: JSON.parse(String(init?.body ?? '{}')) });
      if (url === '/api/admin/applications') return Promise.resolve(json({ id: 'a-1' }, 201));
      return Promise.resolve(
        json({
          applicationId: 'a-1',
          externalUrl: 'https://wiki.example.test',
          userHeader: 'Remote-User',
          emailHeader: 'Remote-Email',
          nameHeader: 'Remote-Name',
          groupsHeader: 'Remote-Groups',
          sessionMinutes: 60,
          syntraUrl: 'https://idm.example.test',
          pathPrefix: prefix,
          verifyUrl: `https://idm.example.test${prefix}/verify`,
          verifyRedirectUrl: `https://idm.example.test${prefix}/verify/redirect`,
          signOutUrl: `https://wiki.example.test${prefix}/sign-out`,
          secretHeader: 'X-Syntra-Proxy-Secret',
          secret: 'sps_once',
        }),
      );
    });
    renderForm();

    await user.type(screen.getByLabelText(/^name$/i), 'Team Wiki');
    await user.selectOptions(screen.getByLabelText(/^sign-in$/i), 'proxy');
    expect(screen.queryByLabelText(/launch url/i)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/external url/i), 'https://wiki.example.test/app');
    await user.click(screen.getByRole('button', { name: /save application/i }));
    expect(await screen.findAllByText(/without a path/)).not.toHaveLength(0);
    expect(calls).toHaveLength(0);

    await user.clear(screen.getByLabelText(/external url/i));
    await user.type(screen.getByLabelText(/external url/i), 'https://wiki.example.test');
    await user.click(screen.getByRole('button', { name: /save application/i }));

    expect(await screen.findByLabelText('Proxy secret')).toHaveValue('sps_once');
    expect(screen.getByLabelText('nginx configuration')).toHaveTextContent('"sps_once"');
    expect(calls).toEqual([
      { url: '/api/admin/applications', method: 'POST', body: { name: 'Team Wiki', slug: 'team-wiki', type: 'proxy' } },
      { url: '/api/admin/applications/a-1/proxy', method: 'PUT', body: { externalUrl: 'https://wiki.example.test' } },
    ]);
  });
});
