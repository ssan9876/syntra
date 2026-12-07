import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApplicationProxy } from './ApplicationProxy.js';

const granted = new Set<string>(['access.manage']);

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  }) as never;

const APP = '22222222-2222-4222-8222-222222222222';
const URL_ = `/api/admin/applications/${APP}/proxy`;
const PREFIX = `/api/forward-auth/11111111-1111-4111-8111-111111111111/${APP}`;
const saved = (over: Record<string, unknown> = {}) => ({
  applicationId: APP,
  externalUrl: 'https://wiki.example.com',
  userHeader: 'Remote-User',
  emailHeader: 'Remote-Email',
  nameHeader: 'Remote-Name',
  groupsHeader: 'Remote-Groups',
  sessionMinutes: 60,
  syntraUrl: 'https://idm.example.com',
  pathPrefix: PREFIX,
  verifyUrl: `https://idm.example.com${PREFIX}/verify`,
  verifyRedirectUrl: `https://idm.example.com${PREFIX}/verify/redirect`,
  signOutUrl: `https://wiki.example.com${PREFIX}/sign-out`,
  secretHeader: 'X-Syntra-Proxy-Secret',
  ...over,
});

let current: ReturnType<typeof saved> | null;
let sent: Record<string, unknown>[];

beforeEach(() => {
  vi.restoreAllMocks();
  granted.clear();
  granted.add('access.manage');
  sent = [];
  current = null;
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === URL_ && method === 'GET') {
      return Promise.resolve(current ? json(current) : json({ title: 'Not configured', status: 404 }, 404));
    }
    if (url === URL_ && method === 'PUT') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if (body.externalUrl === 'https://wiki.example.com/app') {
        return Promise.resolve(
          json(
            {
              title: 'Proxy settings not saved',
              status: 422,
              detail: 'Must be an address without a path, such as https://wiki.example.com.',
              errors: [{ path: 'externalUrl', message: 'Must be an address without a path, such as https://wiki.example.com.' }],
            },
            422,
          ),
        );
      }
      const first = current === null || body.rotateSecret === true;
      current = saved({ externalUrl: body.externalUrl, userHeader: body.userHeader });
      return Promise.resolve(json({ ...current, ...(first ? { secret: 'sps_issued' } : {}) }));
    }
    return Promise.reject(new Error(`unmocked fetch: ${method} ${url}`));
  }) as never);
});

describe('ApplicationProxy', () => {
  it('first save: shows the secret once and puts it into the configuration', async () => {
    const user = userEvent.setup();
    render(<ApplicationProxy applicationId={APP} slug="wiki" />);

    expect(await screen.findByText('Not configured. Enter the external URL and save.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('External URL'), 'https://wiki.example.com');
    await user.click(screen.getByRole('button', { name: 'Save proxy settings' }));

    expect(await screen.findByLabelText('Proxy secret')).toHaveValue('sps_issued');
    expect(sent[0]).toEqual({
      externalUrl: 'https://wiki.example.com',
      userHeader: 'Remote-User',
      emailHeader: 'Remote-Email',
      nameHeader: 'Remote-Name',
      groupsHeader: 'Remote-Groups',
      sessionMinutes: 60,
    });
    expect(screen.getByLabelText('nginx configuration')).toHaveTextContent('"sps_issued"');

    await user.selectOptions(screen.getByLabelText('Configuration for'), 'caddy');
    expect(screen.getByLabelText('Caddy configuration')).toHaveTextContent('header_up X-Syntra-Proxy-Secret "sps_issued"');
  });

  it('an existing configuration: placeholder for the secret, and a new one only on request', async () => {
    current = saved();
    const user = userEvent.setup();
    render(<ApplicationProxy applicationId={APP} slug="wiki" />);

    expect(await screen.findByLabelText('nginx configuration')).toHaveTextContent('<proxy secret>');
    expect(screen.queryByLabelText('Proxy secret')).not.toBeInTheDocument();

    await user.click(screen.getByLabelText('Issue a new proxy secret'));
    expect(screen.getByText('The current secret stops working on save.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save proxy settings' }));
    await waitFor(() => expect(sent[0]).toMatchObject({ rotateSecret: true }));
    expect(await screen.findByLabelText('Proxy secret')).toHaveValue('sps_issued');
  });

  it('marks the field the server refused', async () => {
    current = saved();
    const user = userEvent.setup();
    render(<ApplicationProxy applicationId={APP} slug="wiki" />);
    const field = await screen.findByLabelText('External URL');
    await user.clear(field);
    await user.type(field, 'https://wiki.example.com/app');
    await user.click(screen.getByRole('button', { name: 'Save proxy settings' }));
    expect(await screen.findByLabelText('External URL')).toHaveAttribute('aria-invalid', 'true');
  });

  it('read-only without access.manage', async () => {
    granted.clear();
    current = saved();
    render(<ApplicationProxy applicationId={APP} slug="wiki" />);
    expect(await screen.findByLabelText('External URL')).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Save proxy settings' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Issue a new proxy secret')).not.toBeInTheDocument();
  });
});
