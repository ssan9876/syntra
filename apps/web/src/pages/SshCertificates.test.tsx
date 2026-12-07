import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { SessionProvider } from '../session/SessionProvider.js';
import { SshCertificates, certificateFile } from './SshCertificates.js';

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });

const APP = '00000000-0000-4000-8000-0000000000aa';
const CERT = '00000000-0000-4000-8000-000000000001';
// Shaped like a public key line. The server is mocked, so the bytes do not matter.
const KEY = `ssh-ed25519 ${btoa('ssh-ed25519 test key')} jdoe@laptop`;

const view = {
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
};

let calls: { method: string; url: string; body: unknown }[];
let issueAnswer: () => Response;
let certificates: unknown[];

beforeEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  calls = [];
  certificates = [];
  issueAnswer = () => json({ status: 'issued', ...view, certificate: 'ssh-ed25519-cert-v01@openssh.com AAAA jdoe', limitedByAccessEnd: false }, 201);
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === '/api/portal/ssh') {
      return Promise.resolve(
        json({
          applications: [{ id: APP, name: 'Web servers', maxLifetimeMinutes: 480, requireFreshFactor: false, principals: ['jdoe@web'] }],
          certificates,
        }),
      );
    }
    if (url === '/api/portal/ssh/certificates' && method === 'POST') {
      certificates = [view];
      return Promise.resolve(issueAnswer());
    }
    if (url === `/api/portal/ssh/certificates/${CERT}` && method === 'DELETE') {
      certificates = [{ ...view, revokedAt: '2026-12-06T11:00:00.000Z', revokedReason: 'revoked' }];
      return Promise.resolve(json(null, 204));
    }
    if (url.endsWith('/api/auth/session')) return Promise.resolve(json({}, 401));
    return Promise.resolve(json({}));
  }) as never);
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <SessionProvider>
        <SshCertificates />
      </SessionProvider>
    </MemoryRouter>,
  );

describe('the portal SSH page', () => {
  it('sends the public key and shows the certificate with where to save it', async () => {
    renderPage();
    expect(await screen.findByText(/Valid for up to 8 hours. Logins: jdoe@web./)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Public key'), KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Get certificate' }));
    expect(await screen.findByText(/Save it as ~\/.ssh\/id_ed25519-cert.pub/)).toBeInTheDocument();
    expect(screen.getByText('ssh jdoe@<server>')).toBeInTheDocument();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({ applicationId: APP, publicKey: KEY });
    expect(await screen.findByText(/Web servers · serial 42/)).toBeInTheDocument();
  });

  it('marks the key field when the server rejects the key', async () => {
    issueAnswer = () =>
      json(
        {
          type: 'https://syntra.dev/problems/invalid-key',
          title: 'Public key not accepted',
          status: 400,
          detail: 'That is a private key. Paste the .pub file.',
          errors: [{ path: 'publicKey', message: 'private_key' }],
        },
        400,
      );
    renderPage();
    await userEvent.type(await screen.findByLabelText('Public key'), `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----`);
    await userEvent.click(screen.getByRole('button', { name: 'Get certificate' }));
    expect(await screen.findByText('That is a private key. Paste the .pub file.')).toBeInTheDocument();
  });

  it('asks for a fresh second factor and keeps the pasted key', async () => {
    issueAnswer = () =>
      json({ type: 'https://syntra.dev/problems/step-up-required', title: 'Confirm it is you first', status: 403, detail: 'x' }, 403);
    renderPage();
    await userEvent.type(await screen.findByLabelText('Public key'), KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Get certificate' }));
    const link = await screen.findByRole('link', { name: 'Sign in again' });
    expect(link.getAttribute('href')).toBe(`/login?step_up=1&next=${encodeURIComponent(`/ssh?application=${APP}`)}`);
    expect(sessionStorage.getItem('syntra.ssh.publicKey')).toBe(KEY);
  });

  it('revokes one of the person\'s own certificates', async () => {
    certificates = [view];
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.getByText('Revoked')).toBeInTheDocument());
  });

  it('names the certificate file after the key type', () => {
    expect(certificateFile('ssh-ed25519')).toBe('~/.ssh/id_ed25519-cert.pub');
    expect(certificateFile('ecdsa-sha2-nistp256')).toBe('~/.ssh/id_ecdsa-cert.pub');
    expect(certificateFile('ssh-rsa')).toBe('~/.ssh/id_rsa-cert.pub');
    expect(certificateFile('sk-ssh-ed25519@openssh.com')).toBe('~/.ssh/id_ed25519_sk-cert.pub');
  });
});
