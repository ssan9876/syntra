import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApplicationSsh, fetchCommands } from './ApplicationSsh.js';
import { AccountSshCertificates } from './AccountSshCertificates.js';
import { SshCaPage } from './SshCaPage.js';

const granted = new Set<string>(['access.manage', 'tenant.manage']);

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  }) as never;

const APP = '00000000-0000-4000-8000-0000000000aa';
const CERT = '00000000-0000-4000-8000-000000000001';
const config = {
  applicationId: APP,
  principalTemplates: ['{login}@{application}'],
  fixedPrincipals: [],
  maxLifetimeMinutes: 480,
  permitPty: true,
  permitPortForwarding: false,
  permitAgentForwarding: false,
  permitX11Forwarding: false,
  sourceAddresses: [],
  requireFreshFactor: false,
  serverTokenCreatedAt: null,
  sshdConfig: ['TrustedUserCAKeys /etc/ssh/syntra_user_ca.pub', 'AuthorizedPrincipalsCommand /bin/echo %u@web'],
  revokedKeysUrl: `https://id.example.test/ssh/applications/${APP}/revoked-keys`,
  caKeysUrl: `https://id.example.test/ssh/applications/${APP}/ca-keys`,
};

let calls: { method: string; url: string; body: unknown }[];
let routes: (method: string, url: string) => Response | undefined;

beforeEach(() => {
  vi.restoreAllMocks();
  calls = [];
  routes = () => undefined;
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const answer = routes(method, url);
    return answer ? Promise.resolve(answer) : Promise.reject(new Error(`unmocked fetch: ${method} ${url}`));
  }) as never);
});

describe('ApplicationSsh', () => {
  it('saves the settings with lifetime in minutes and lists the sshd_config lines', async () => {
    routes = (method, url) => {
      if (url === `/api/admin/applications/${APP}/ssh` && method === 'GET') return json(config);
      if (url === `/api/admin/applications/${APP}/ssh` && method === 'PUT') return json({ ...config, maxLifetimeMinutes: 120 });
      return undefined;
    };
    render(<MemoryRouter><ApplicationSsh applicationId={APP} slug="web" /></MemoryRouter>);
    expect(await screen.findByText(/AuthorizedPrincipalsCommand \/bin\/echo %u@web/)).toBeInTheDocument();
    const hours = screen.getByLabelText('Maximum lifetime in hours');
    await userEvent.clear(hours);
    await userEvent.type(hours, '2');
    await userEvent.click(screen.getByLabelText('Agent forwarding'));
    await userEvent.click(screen.getByRole('button', { name: 'Save SSH settings' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = calls.find((c) => c.method === 'PUT')!.body as Record<string, unknown>;
    expect(put.maxLifetimeMinutes).toBe(120);
    expect(put.permitAgentForwarding).toBe(true);
    expect(put.principalTemplates).toEqual(['{login}@{application}']);
  });

  it('warns when a principal is not scoped to the application', async () => {
    routes = (method, url) =>
      url === `/api/admin/applications/${APP}/ssh` && method === 'GET' ? json({ ...config, fixedPrincipals: ['deploy'] }) : undefined;
    render(<MemoryRouter><ApplicationSsh applicationId={APP} slug="web" /></MemoryRouter>);
    expect(await screen.findByText(/A principal without @web/)).toBeInTheDocument();
  });

  it('shows the server token once, and the elevation prompt when it is refused', async () => {
    let refuse = true;
    routes = (method, url) => {
      if (url === `/api/admin/applications/${APP}/ssh` && method === 'GET') return json(config);
      if (url.endsWith('/ssh/server-token') && refuse) {
        return json({ type: 'https://syntra.dev/problems/step-up-required', title: 'Confirm it is you first', status: 403, detail: 'Elevate again.' }, 403);
      }
      if (url.endsWith('/ssh/server-token')) return json({ token: 'syntra_ssh_abc', createdAt: '2026-12-06T10:00:00.000Z' }, 201);
      return undefined;
    };
    render(<MemoryRouter><ApplicationSsh applicationId={APP} slug="web" /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Make server token' }));
    expect(await screen.findByText('Elevate again.')).toBeInTheDocument();
    refuse = false;
    await userEvent.click(screen.getByRole('button', { name: 'Make server token' }));
    expect(await screen.findByText('syntra_ssh_abc')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Replace server token' })).toBeInTheDocument();
  });

  it('builds fetch commands that replace each file atomically', () => {
    const commands = fetchCommands(config).split('\n');
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain(config.caKeysUrl);
    expect(commands[1]).toContain('mv /etc/ssh/syntra_revoked_keys.new /etc/ssh/syntra_revoked_keys');
  });
});

describe('AccountSshCertificates', () => {
  const view = (over: Record<string, unknown> = {}) => ({
    id: CERT,
    applicationId: APP,
    applicationName: 'Web servers',
    login: 'jdoe',
    serial: '42',
    keyId: `jdoe:${CERT}`,
    principals: ['jdoe@web'],
    validAfter: '2026-12-06T09:55:00.000Z',
    validBefore: '2026-12-06T18:00:00.000Z',
    publicKeyType: 'ssh-ed25519',
    publicKeyFingerprint: 'SHA256:abc',
    createdAt: '2026-12-06T10:00:00.000Z',
    revokedAt: null,
    revokedReason: null,
    ...over,
  });

  it('revokes a certificate and then shows it as revoked', async () => {
    let revoked = false;
    routes = (method, url) => {
      if (url === '/api/admin/users/u-1/ssh-certificates' && method === 'GET') {
        return json({ certificates: [revoked ? view({ revokedAt: '2026-12-06T11:00:00.000Z', revokedReason: 'revoked' }) : view()] });
      }
      if (url === `/api/admin/users/u-1/ssh-certificates/${CERT}` && method === 'DELETE') {
        revoked = true;
        return json(null, 204);
      }
      return undefined;
    };
    render(<MemoryRouter><AccountSshCertificates userId="u-1" /></MemoryRouter>);
    expect(await screen.findByText(/Serial 42 · jdoe@web/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Revoked')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
  });

  it('says why a certificate was revoked automatically', async () => {
    routes = (method, url) =>
      url === '/api/admin/users/u-1/ssh-certificates'
        ? json({ certificates: [view({ revokedAt: '2026-12-06T11:00:00.000Z', revokedReason: 'access_ended' })] })
        : undefined;
    render(<MemoryRouter><AccountSshCertificates userId="u-1" /></MemoryRouter>);
    expect(await screen.findByText('Revoked: access ended')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  });
});

describe('SshCaPage', () => {
  it('offers to create the CA when there is none', async () => {
    let created = false;
    routes = (method, url) => {
      if (url === '/api/admin/ssh/ca' && method === 'GET') {
        return json(
          created
            ? {
                keys: [{ kid: 'SHA256:ca', status: 'active', publicKey: 'ssh-ed25519 AAAA ca', createdAt: '2026-12-06T10:00:00.000Z', trustedUntil: null }],
                trustedUserCaKeys: 'ssh-ed25519 AAAA ca\n',
                sshdConfig: ['TrustedUserCAKeys /etc/ssh/syntra_user_ca.pub'],
              }
            : { keys: [], trustedUserCaKeys: '', sshdConfig: [] },
        );
      }
      if (url === '/api/admin/ssh/ca' && method === 'POST') {
        created = true;
        return json(null, 204);
      }
      return undefined;
    };
    render(<MemoryRouter><SshCaPage /></MemoryRouter>);
    expect(await screen.findByText('No SSH CA yet')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Create SSH CA' }));
    expect(await screen.findByText('SHA256:ca')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it('rotates with the overlap given in days', async () => {
    routes = (method, url) => {
      if (url === '/api/admin/ssh/ca' && method === 'GET') {
        return json({
          keys: [{ kid: 'SHA256:ca', status: 'active', publicKey: 'ssh-ed25519 AAAA ca', createdAt: '2026-12-06T10:00:00.000Z', trustedUntil: null }],
          trustedUserCaKeys: 'ssh-ed25519 AAAA ca\n',
          sshdConfig: ['TrustedUserCAKeys /etc/ssh/syntra_user_ca.pub'],
        });
      }
      if (url === '/api/admin/ssh/ca/rotate' && method === 'POST') return json({ kid: 'SHA256:new' });
      return undefined;
    };
    render(<MemoryRouter><SshCaPage /></MemoryRouter>);
    const overlap = await screen.findByLabelText('Keep the old key trusted for, in days');
    await userEvent.clear(overlap);
    await userEvent.type(overlap, '3');
    await userEvent.click(screen.getByRole('button', { name: 'Rotate SSH CA' }));
    await waitFor(() => expect(calls.find((c) => c.url === '/api/admin/ssh/ca/rotate')?.body).toEqual({ overlapDays: 3 }));
  });
});
