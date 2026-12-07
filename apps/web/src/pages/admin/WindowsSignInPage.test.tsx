import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@syntra/ui';
import { WindowsSignInPage } from './WindowsSignInPage.js';

const granted = new Set<string>(['access.read', 'access.manage', 'sync.read']);

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const SOURCE = '33333333-3333-4333-8333-333333333333';

const settings = {
  enabled: false,
  realm: 'CORP.EXAMPLE.COM',
  servicePrincipal: 'HTTP/sso.corp.example.com',
  directorySourceId: SOURCE,
  matchBy: 'samAccountName',
  keys: [
    { principal: 'HTTP/sso.corp.example.com', realm: 'CORP.EXAMPLE.COM', kvno: 3, etype: 'aes256-cts-hmac-sha1-96', matches: true },
    { principal: 'HTTP/old.corp.example.com', realm: 'CORP.EXAMPLE.COM', kvno: 2, etype: 'aes128-cts-hmac-sha1-96', matches: false },
  ],
  keytabUploadedAt: '2026-12-01T10:00:00.000Z',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
  });

interface Sent {
  method: string;
  url: string;
  body: unknown;
}

function mockApi(write: (call: Sent) => Response) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      const call = { method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      sent.push(call);
      return Promise.resolve(write(call));
    }
    if (url === '/api/admin/sources') {
      return Promise.resolve(json({ sources: [{ id: SOURCE, name: 'Corp AD', type: 'ldap' }, { id: 'x', name: 'HR', type: 'scim' }] }));
    }
    return Promise.resolve(json(settings));
  });
  return sent;
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <ToastProvider>
        <WindowsSignInPage />
      </ToastProvider>
    </MemoryRouter>,
  );

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe('WindowsSignInPage', () => {
  it('shows each key by version and enctype, and flags one for another principal', async () => {
    mockApi(() => json(settings));
    renderPage();
    expect(await screen.findByText('HTTP/sso.corp.example.com@CORP.EXAMPLE.COM, version 3, aes256-cts-hmac-sha1-96')).toBeInTheDocument();
    expect(screen.getByText('Other principal')).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();
    // Only LDAP sources can back Windows sign-in.
    expect(screen.queryByRole('option', { name: 'HR' })).toBeNull();
    expect(screen.getByText(/ktpass \/princ HTTP\/sso\.corp\.example\.com@CORP\.EXAMPLE\.COM/)).toBeInTheDocument();
  });

  it('saves the settings it shows', async () => {
    const sent = mockApi(() => json({ ...settings, enabled: true }));
    renderPage();
    await userEvent.click(await screen.findByLabelText('Turn on Windows sign-in'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: 'PUT',
      url: '/api/admin/kerberos',
      body: {
        enabled: true,
        realm: 'CORP.EXAMPLE.COM',
        servicePrincipal: 'HTTP/sso.corp.example.com',
        directorySourceId: SOURCE,
        matchBy: 'samAccountName',
      },
    });
    expect(await screen.findByText('On')).toBeInTheDocument();
  });

  it('puts a refusal against the field it names', async () => {
    mockApi(() =>
      json(
        {
          type: 'https://syntra.dev/problems/invalid-kerberos-settings',
          title: 'Windows sign-in not saved',
          status: 400,
          detail: 'Realm must look like CORP.EXAMPLE.COM.',
          errors: [{ path: 'realm', message: 'Realm must look like CORP.EXAMPLE.COM.' }],
        },
        400,
      ),
    );
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByLabelText('Realm')).toHaveAttribute('aria-invalid', 'true');
  });

  it('uploads a keytab as base64 and lists what was left out', async () => {
    const sent = mockApi(() =>
      json({ ...settings, skipped: [{ principal: 'HTTP/sso.corp.example.com', realm: 'CORP.EXAMPLE.COM', kvno: 3, etype: 'rc4-hmac' }] }),
    );
    renderPage();
    const input = await screen.findByLabelText('Keytab file');
    await userEvent.upload(input, new File([new Uint8Array([5, 2, 0, 0])], 'syntra.keytab'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', url: '/api/admin/kerberos/keytab', body: { keytab: 'BQIAAA==' } });
    expect(await screen.findByText('Left out, not AES: rc4-hmac (3)')).toBeInTheDocument();
  });

  it('is read-only without access.manage', async () => {
    granted.delete('access.manage');
    try {
      mockApi(() => json(settings));
      renderPage();
      expect(await screen.findByLabelText('Realm')).toHaveAttribute('readonly');
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Upload keytab' })).toBeNull();
    } finally {
      granted.add('access.manage');
    }
  });
});
