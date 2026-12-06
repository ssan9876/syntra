import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApplicationLdapActivity } from './ApplicationLdapActivity.js';

const granted = new Set<string>(['audit.read']);

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const APP = '00000000-0000-4000-8000-0000000000aa';
const URL_ = `/api/admin/applications/${APP}/ldap/activity`;

const bind = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  occurredAt: `2026-12-05T10:0${n}:00.000Z`,
  login: 'jane',
  accountKind: 'person',
  sourceIp: '192.0.2.10',
  outcome: 'success',
  reason: null,
  credential: 'app_password',
  ...over,
});

let body: unknown;
let status: number;
let fetched: string[];

beforeEach(() => {
  vi.restoreAllMocks();
  granted.add('audit.read');
  status = 200;
  fetched = [];
  body = {
    recentBinds: [
      bind(3),
      bind(2, { login: 'john', sourceIp: '192.0.2.20', outcome: 'failure', reason: 'app_password_expired', credential: null }),
      bind(1, { login: 'svc-nas', outcome: 'failure', reason: 'something_new', credential: null }),
    ],
    blocked: [
      { scope: 'login', login: 'john', address: null, blockedUntil: '2999-01-01T10:00:00.000Z' },
      { scope: 'address', login: null, address: '192.0.2.77', blockedUntil: '2999-01-01T09:00:00.000Z' },
      { scope: 'login', login: 'lifted', address: null, blockedUntil: '2026-01-01T09:00:00.000Z' },
    ],
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL) => {
    fetched.push(String(input));
    if (String(input) !== URL_) return Promise.reject(new Error(`unmocked fetch: ${String(input)}`));
    return Promise.resolve(
      new Response(JSON.stringify(status === 200 ? body : { type: 'about:blank', title: 'Error', status }), {
        status,
        headers: { 'content-type': status === 200 ? 'application/json' : 'application/problem+json' },
      }),
    );
  }) as never);
});

const renderPanel = () =>
  render(
    <MemoryRouter>
      <ApplicationLdapActivity applicationId={APP} />
    </MemoryRouter>,
  );

describe('ApplicationLdapActivity', () => {
  it('lists recent binds in the order given, with login, address and result', async () => {
    renderPanel();
    const table = await screen.findByRole('table', { name: 'Recent binds' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('jane');
    expect(rows[0]).toHaveTextContent('192.0.2.10');
    expect(rows[0]).toHaveTextContent('Bound with an app password');
    expect(rows[1]).toHaveTextContent('john');
    expect(rows[1]).toHaveTextContent('192.0.2.20');
    expect(rows[1]).toHaveTextContent('App password expired');
    // A reason this console has no words for is shown as recorded.
    expect(rows[2]).toHaveTextContent('Refused: something_new');
  });

  it('links to the audit log filtered to the application', async () => {
    renderPanel();
    expect(await screen.findByRole('link', { name: 'All binds in Activity' })).toHaveAttribute(
      'href',
      `/admin/activity?tab=all&action=ldap.bind&target=${APP}`,
    );
  });

  it('lists the logins and addresses blocked now, without one that has lifted, and no way to unblock', async () => {
    renderPanel();
    const table = await screen.findByRole('table', { name: 'Blocked now' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Login john');
    expect(rows[0]).toHaveTextContent('2999');
    expect(rows[1]).toHaveTextContent('Address 192.0.2.77');
    expect(screen.queryByText(/lifted/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says so when there are no binds and no blocks', async () => {
    body = { recentBinds: [], blocked: [] };
    renderPanel();
    expect(await screen.findByText('No binds yet')).toBeInTheDocument();
    expect(screen.getByText('No blocks')).toBeInTheDocument();
  });

  it('says so when it does not load', async () => {
    status = 500;
    renderPanel();
    expect(await screen.findByText('Recent binds did not load. Try again.')).toBeInTheDocument();
    expect(screen.getByText('Blocks did not load. Try again.')).toBeInTheDocument();
  });

  it('renders nothing and asks for nothing without audit.read', () => {
    granted.delete('audit.read');
    const { container } = renderPanel();
    expect(container).toBeEmptyDOMElement();
    expect(fetched).toEqual([]);
  });
});
