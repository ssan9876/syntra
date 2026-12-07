import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApplicationSso } from './ApplicationSso.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status < 400 ? 'application/json' : 'application/problem+json',
    },
  });

const samlConfig = (over: Record<string, unknown> = {}) => ({
  spEntityId: 'https://slack.com',
  acsUrls: ['https://acme.slack.com/sso/saml'],
  defaultAcsUrl: 'https://acme.slack.com/sso/saml',
  nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
  nameIdClaim: null,
  spCertificates: [],
  wantAuthnRequestsSigned: true,
  encryptAssertions: false,
  encryptionCertificate: null,
  sloUrl: null,
  sloBinding: 'HTTP-POST',
  allowIdpInitiated: false,
  assertionLifetimeMs: 300000,
  ...over,
});

const oidcClient = (over: Record<string, unknown> = {}) => ({
  clientId: 'grafana-abc',
  redirectUris: ['https://grafana.acme.test/login/generic_oauth'],
  postLogoutRedirectUris: [],
  grantTypes: ['authorization_code', 'refresh_token'],
  clientCredentialsEnabled: false,
  scopes: ['openid', 'profile', 'email'],
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 1209600,
  ...over,
});

function mockApi(options: {
  saml?: unknown | null;
  oidc?: unknown | null;
  deliveries?: unknown[];
  write?: () => Response;
}) {
  const sent: { url: string; method: string; body: unknown }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      sent.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      return Promise.resolve(options.write ? options.write() : json({}));
    }
    if (url.endsWith('/logout-deliveries')) {
      return Promise.resolve(json({ deliveries: options.deliveries ?? [] }));
    }
    if (url.endsWith('/saml')) {
      return Promise.resolve(
        options.saml ? json(options.saml) : json({ title: 'Not configured', status: 404 }, 404),
      );
    }
    return Promise.resolve(
      options.oidc ? json(options.oidc) : json({ title: 'Not configured', status: 404 }, 404),
    );
  });
  return sent;
}

const renderPanel = () =>
  render(
    <MemoryRouter>
      <ApplicationSso applicationId="app-1" />
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.restoreAllMocks();
});

/**
 * With IdP-initiated sign-in off the portal tile opens the application's
 * launch address, so the panel shows it beside that switch and says so.
 */
describe('ApplicationSso launch address', () => {
  const renderWith = (launchUrl: string | null, onApplicationSaved = () => {}) =>
    render(
      <MemoryRouter>
        <ApplicationSso
          applicationId="app-1"
          launchUrl={launchUrl}
          onApplicationSaved={onApplicationSaved}
        />
      </MemoryRouter>,
    );

  it('warns when IdP-initiated sign-in is off and there is no launch address', async () => {
    mockApi({ saml: samlConfig({ allowIdpInitiated: false }) });
    renderWith(null);
    await screen.findByLabelText(/launch address/i);
    expect(screen.getByText(/the portal tile cannot open this application/i)).toBeInTheDocument();
  });

  it('does not warn when a launch address is set', async () => {
    mockApi({ saml: samlConfig({ allowIdpInitiated: false }) });
    renderWith('https://acme.slack.com');
    expect(await screen.findByDisplayValue('https://acme.slack.com')).toBeInTheDocument();
    expect(screen.queryByText(/tile cannot open/i)).not.toBeInTheDocument();
  });

  it('says nothing about it when sign-in starts at Syntra', async () => {
    mockApi({ saml: samlConfig({ allowIdpInitiated: true }) });
    renderWith(null);
    await screen.findByLabelText(/launch address/i);
    expect(screen.queryByText(/tile cannot open/i)).not.toBeInTheDocument();
  });

  it('saves a changed launch address on the application, after the SAML settings', async () => {
    const user = userEvent.setup();
    const saved = vi.fn();
    const sent = mockApi({ saml: samlConfig({ allowIdpInitiated: false }) });
    renderWith(null, saved);

    await user.type(await screen.findByLabelText(/launch address/i), 'https://acme.slack.com/sso');
    await user.click(screen.getByRole('button', { name: /save saml settings/i }));

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]!.url).toContain('/api/admin/applications/app-1/saml');
    expect(sent[1]).toMatchObject({
      url: '/api/admin/applications/app-1',
      method: 'PUT',
      body: { launchUrl: 'https://acme.slack.com/sso' },
    });
    await waitFor(() => expect(saved).toHaveBeenCalled());
  });

  it('refuses to empty a launch address rather than pretending to', async () => {
    const user = userEvent.setup();
    const sent = mockApi({ saml: samlConfig({ allowIdpInitiated: false }) });
    renderWith('https://acme.slack.com');

    await user.clear(await screen.findByDisplayValue('https://acme.slack.com'));
    await user.click(screen.getByRole('button', { name: /save saml settings/i }));

    expect(await screen.findAllByText(/cannot be cleared/i)).not.toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

describe('ApplicationSso single logout', () => {
  it('sends the SOAP URL, the binding and the propagation switch with the rest', async () => {
    const user = userEvent.setup();
    const sent = mockApi({ saml: samlConfig({ sloSoapUrl: null, sloPropagate: true }) });
    renderPanel();

    await user.type(
      await screen.findByLabelText(/SOAP single logout URL/i),
      'https://acme.slack.com/slo/soap',
    );
    await user.selectOptions(screen.getByLabelText(/single logout binding/i), 'HTTP-Redirect');
    await user.click(screen.getByLabelText(/sign out of this application when the Syntra session ends/i));
    await user.click(screen.getByRole('button', { name: /save saml settings/i }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({
      sloSoapUrl: 'https://acme.slack.com/slo/soap',
      sloBinding: 'HTTP-Redirect',
      sloPropagate: false,
    });
  });

  it('lists the logout deliveries with their result', async () => {
    mockApi({
      saml: samlConfig(),
      deliveries: [
        {
          id: 'd1', protocol: 'saml', channel: 'back', state: 'delivered', attempts: 1,
          lastStatus: 200, lastError: null, deliveredAt: '2026-12-06T10:00:00.000Z',
          createdAt: '2026-12-06T10:00:00.000Z',
        },
        {
          id: 'd2', protocol: 'saml', channel: 'front', state: 'skipped', attempts: 0,
          lastStatus: null, lastError: 'Skipped: no browser to carry a front-channel logout.',
          deliveredAt: null, createdAt: '2026-12-06T09:00:00.000Z',
        },
      ],
    });
    renderPanel();
    expect(await screen.findByText('SAML over SOAP')).toBeInTheDocument();
    expect(screen.getByText('Delivered')).toBeInTheDocument();
    expect(screen.getByText('SAML through the browser')).toBeInTheDocument();
    expect(screen.getByText(/no browser to carry/i)).toBeInTheDocument();
  });

  it('says so when nothing was sent yet', async () => {
    mockApi({ saml: samlConfig() });
    renderPanel();
    expect(await screen.findByText('No logout deliveries yet')).toBeInTheDocument();
  });
});

describe('ApplicationSso', () => {
  it('says so plainly when the application uses neither protocol', async () => {
    mockApi({});
    renderPanel();
    expect(await screen.findByText(/no SAML or OpenID Connect/i)).toBeInTheDocument();
  });

  it('shows the SAML settings the catalog wrote', async () => {
    mockApi({ saml: samlConfig() });
    renderPanel();
    expect(await screen.findByDisplayValue('https://slack.com')).toBeInTheDocument();
    expect(screen.getByDisplayValue('https://acme.slack.com/sso/saml')).toBeInTheDocument();
  });

  it('offers a place to paste the certificate the catalog leaves empty', async () => {
    // The gap this whole panel exists to close: the catalog deliberately does
    // not invent a signing certificate, and there was nowhere to supply one.
    mockApi({ saml: samlConfig() });
    renderPanel();
    expect(await screen.findByLabelText(/signing certificates/i)).toBeInTheDocument();
  });

  it('splits a pasted blob into whole certificates', async () => {
    const user = userEvent.setup();
    const sent = mockApi({ saml: samlConfig() });
    renderPanel();

    const box = await screen.findByLabelText(/signing certificates/i);
    // Two certificates, one after the other, which is how a vendor hands them
    // over. Splitting on newlines would send sixteen lines of base64 as
    // sixteen certificates.
    await user.click(box);
    await user.paste(
      '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n' +
        '-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----',
    );
    await user.click(screen.getByRole('button', { name: /save saml settings/i }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect((sent[0]!.body as { spCertificates: string[] }).spCertificates).toHaveLength(2);
  });

  it('sends a metadata URL as a url and pasted XML as xml', async () => {
    const user = userEvent.setup();
    const sent = mockApi({ saml: samlConfig() });
    renderPanel();

    const box = await screen.findByLabelText(/service provider metadata/i);
    await user.type(box, 'https://sp.example.test/metadata');
    await user.click(screen.getByRole('button', { name: /^import$/i }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toEqual({ url: 'https://sp.example.test/metadata' });
  });

  it('keeps the signed-request requirement visible as a choice', async () => {
    // It defaults to true by ruling, and an administrator turning it off
    // should be doing so deliberately rather than inheriting it.
    mockApi({ saml: samlConfig() });
    renderPanel();
    expect(
      await screen.findByLabelText(/require the service provider to sign/i),
    ).toBeChecked();
  });

  it('carries through SAML settings this form does not show', async () => {
    // `upsertSamlConfig` writes every column and the request schema defaults
    // anything absent, so a body carrying only the six fields on screen would
    // switch off assertion encryption and drop its certificate — on every
    // save, silently.
    const user = userEvent.setup();
    const sent = mockApi({
      saml: samlConfig({
        encryptAssertions: true,
        encryptionCertificate: '-----BEGIN CERTIFICATE-----ZZZ-----END CERTIFICATE-----',
        assertionLifetimeMs: 60000,
        nameIdClaim: 'employeeId',
      }),
    });
    renderPanel();

    await user.click(await screen.findByRole('button', { name: /save saml settings/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({
      encryptAssertions: true,
      assertionLifetimeMs: 60000,
      nameIdClaim: 'employeeId',
    });
  });

  it('keeps a chosen default ACS URL rather than overwriting it with the first', async () => {
    const user = userEvent.setup();
    const sent = mockApi({
      saml: samlConfig({
        acsUrls: ['https://a.example/acs', 'https://b.example/acs'],
        defaultAcsUrl: 'https://b.example/acs',
      }),
    });
    renderPanel();

    await user.click(await screen.findByRole('button', { name: /save saml settings/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    // A deliberate choice, not a position in a list.
    expect(sent[0]!.body).toMatchObject({ defaultAcsUrl: 'https://b.example/acs' });
  });

  it('does not hand back refresh tokens somebody had taken away', async () => {
    // `refreshTokenTtlSeconds: 0` is documented as "issued no refresh tokens
    // at all". Saving a redirect URI must not reset it to fourteen days.
    const user = userEvent.setup();
    const sent = mockApi({ oidc: oidcClient({ refreshTokenTtlSeconds: 0 }) });
    renderPanel();

    await user.click(await screen.findByRole('button', { name: /save openid connect/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({ refreshTokenTtlSeconds: 0 });
  });

  it('exposes the machine-client grant, which had no control at all', async () => {
    // Implemented, enforced at the token endpoint, advertised by the provider
    // — and until this panel it could only be turned on with SQL.
    const user = userEvent.setup();
    const sent = mockApi({ oidc: oidcClient() });
    renderPanel();

    await user.click(await screen.findByLabelText(/machine client/i));
    await user.click(screen.getByRole('button', { name: /save openid connect/i }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({
      clientCredentialsEnabled: true,
      // A machine client takes no grants and no redirect URIs; the contract
      // refuses `authorization_code` without one.
      grantTypes: [],
    });
  });

  it('turns device sign-in on for one client, off by default', async () => {
    const user = userEvent.setup();
    const sent = mockApi({ oidc: oidcClient() });
    renderPanel();

    const box = await screen.findByLabelText(/device sign-in/i);
    expect(box).not.toBeChecked();
    await user.click(box);
    await user.click(screen.getByRole('button', { name: /save openid connect/i }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({
      deviceGrantEnabled: true,
      grantTypes: ['authorization_code', 'refresh_token'],
    });
  });

  it('saves a device-only client without a redirect URI or the code flow', async () => {
    // A CLI has no redirect URI, and the contract refuses the authorization
    // code grant without one.
    const user = userEvent.setup();
    const sent = mockApi({ oidc: oidcClient({ redirectUris: [], deviceGrantEnabled: true }) });
    renderPanel();

    expect(await screen.findByLabelText(/device sign-in/i)).toBeChecked();
    await user.click(screen.getByRole('button', { name: /save openid connect/i }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({
      deviceGrantEnabled: true,
      redirectUris: [],
      grantTypes: ['refresh_token'],
    });
  });

  it('offers no device sign-in to a machine client', async () => {
    const user = userEvent.setup();
    const sent = mockApi({ oidc: oidcClient({ deviceGrantEnabled: true }) });
    renderPanel();

    await user.click(await screen.findByLabelText(/machine client/i));
    expect(screen.queryByLabelText(/device sign-in/i)).toBeNull();
    await user.click(screen.getByRole('button', { name: /save openid connect/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({ clientCredentialsEnabled: true, deviceGrantEnabled: false });
  });

  it('hides redirect URIs once the client is a machine', async () => {
    const user = userEvent.setup();
    mockApi({ oidc: oidcClient() });
    renderPanel();

    expect(await screen.findByLabelText(/redirect uris/i)).toBeInTheDocument();
    await user.click(screen.getByLabelText(/machine client/i));
    expect(screen.queryByLabelText(/redirect uris/i)).toBeNull();
  });

  it('shows a rotated secret once', async () => {
    const user = userEvent.setup();
    mockApi({ oidc: oidcClient(), write: () => json({ clientSecret: 'newsecret123' }) });
    renderPanel();

    await user.click(await screen.findByLabelText(/issue a new client secret/i));
    await user.click(screen.getByRole('button', { name: /save openid connect/i }));

    expect(await screen.findByText('newsecret123')).toBeInTheDocument();
  });

  it('keeps a rotated secret on screen through the re-read that follows the save', async () => {
    // Every reload used to unmount both panels until it settled, so the
    // secret — "not shown again" — vanished the moment the save's re-read
    // started. The re-read is held open here, the way a real network holds
    // it; a mock that answers in a microtask settles before React renders the
    // loading state at all, and would never show the bug.
    const user = userEvent.setup();
    let release: () => void = () => {};
    let reads = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'PUT') return json({ clientSecret: 'newsecret123' });
      if (url.endsWith('/saml')) return json({ title: 'Not configured', status: 404 }, 404);
      if (url.endsWith('/oidc')) {
        reads += 1;
        if (reads > 1) await new Promise<void>((resolve) => (release = resolve));
        return json(oidcClient());
      }
      return json({ saml: [], oidc: [], sets: [] });
    });
    renderPanel();

    await user.click(await screen.findByLabelText(/issue a new client secret/i));
    await user.click(screen.getByRole('button', { name: /save openid connect/i }));

    await waitFor(() => expect(reads).toBe(2));
    // Mid-reload: the panel, and the secret, are still there.
    expect(await screen.findByText('newsecret123')).toBeInTheDocument();
    release();
    await waitFor(() => expect(screen.getByText('newsecret123')).toBeInTheDocument());
  });

  it('summarises a refused list item against the box it was typed in', async () => {
    const user = userEvent.setup();
    mockApi({
      saml: samlConfig(),
      write: () =>
        json(
          {
            title: 'Invalid',
            status: 400,
            errors: [{ path: 'acsUrls.1', message: 'must be an https URL' }],
          },
          400,
        ),
    });
    renderPanel();

    await user.click(await screen.findByRole('button', { name: /save saml settings/i }));
    const link = await screen.findByRole('button', {
      name: 'Assertion consumer URLs: must be an https URL',
    });
    await user.click(link);
    expect(screen.getByLabelText(/assertion consumer urls/i)).toHaveFocus();
  });

  it('shows the server’s refusal rather than a generic failure', async () => {
    const user = userEvent.setup();
    mockApi({
      saml: samlConfig(),
      write: () =>
        json(
          {
            title: 'Invalid',
            detail:
              'Requiring signed requests needs at least one certificate to check them against.',
            status: 400,
          },
          400,
        ),
    });
    renderPanel();

    await user.click(await screen.findByRole('button', { name: /save saml settings/i }));
    expect(
      await screen.findByText(/needs at least one certificate/i),
    ).toBeInTheDocument();
  });
});
