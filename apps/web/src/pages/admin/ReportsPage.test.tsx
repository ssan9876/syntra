import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ReportsPage, describeWhen, toRequestParams } from './ReportsPage.js';
import { ReportResultPage } from './ReportResultPage.js';

const catalog = (over: Record<string, unknown> = {}) => ({
  reports: [
    { id: 'orphan_accounts', family: 'govern', source: 'snapshot', columns: [], readable: true, copyable: false },
    {
      id: 'sign_in_failures',
      family: 'audit',
      source: 'live',
      columns: [],
      readable: true,
      copyable: true,
    },
    { id: 'privileged_holders', family: 'govern', source: 'snapshot', columns: [], readable: false, copyable: false },
  ],
  timeZone: 'Europe/Amsterdam',
  rowLimit: 5000,
  scheduleLimit: 25,
  manageTimeZone: false,
  ...over,
});

const run = (rows: number, truncated = false) => ({
  report: 'sign_in_failures',
  columns: [
    { key: 'occurred_at', type: 'datetime' },
    { key: 'account', type: 'text' },
  ],
  rows: Array.from({ length: rows }, (_, i) => ({ occurred_at: '2026-12-05T10:00:00.000Z', account: `user${i}` })),
  truncated,
  rowLimit: 5000,
  asOf: '2026-12-05T11:00:00.000Z',
  snapshotId: null,
  withheldForScope: 0,
});

let routes: Record<string, () => { status?: number; body: unknown }>;
let sent: { url: string; method: string; body: unknown }[];

beforeEach(() => {
  vi.restoreAllMocks();
  sent = [];
  routes = {
    'GET /api/admin/reports': () => ({ body: catalog() }),
    'GET /api/admin/reports/schedules': () => ({ body: { schedules: [] } }),
    'GET /api/admin/reports/options?kind=systems': () => ({ body: { options: [{ id: 'syntra', label: 'Syntra' }] } }),
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const url = String(input);
    sent.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${url}`];
    if (!route) return Promise.reject(new Error(`unmocked fetch: ${method} ${url}`));
    const { status = 200, body } = route();
    return Promise.resolve(
      new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
      }),
    );
  }) as never);
});

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/reports" element={<ReportsPage />} />
        <Route path="/admin/reports/results/:id" element={<ReportResultPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ReportsPage, Run', () => {
  it('offers only the reports the reader may read', async () => {
    renderAt('/admin/reports');
    const picker = await screen.findByLabelText('Report');
    const labels = within(picker).getAllByRole('option').map((o) => o.textContent);
    expect(labels).toEqual(['Accounts with no person', 'Sign-in failures and lockouts']);
  });

  it('runs a report and pages through its rows, saying when it was truncated', async () => {
    routes['POST /api/admin/reports/run'] = () => ({ body: run(120, true) });
    renderAt('/admin/reports');
    await userEvent.selectOptions(await screen.findByLabelText('Report'), 'sign_in_failures');
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));

    expect(await screen.findByText('Truncated: first 5,000 rows only. Narrow the parameters.')).toBeInTheDocument();
    const table = within(screen.getByRole('region', { name: 'Sign-in failures and lockouts' })).getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(51);
    expect(within(table).getByText('user0')).toBeInTheDocument();
    expect(sent.find((s) => s.method === 'POST')?.body).toEqual({ report: 'sign_in_failures', params: { days: 7 } });

    await userEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(within(screen.getByRole('table')).getByText('user50')).toBeInTheDocument();
  });

  it('offers CSV only for a report the reader may copy', async () => {
    renderAt('/admin/reports');
    await screen.findByLabelText('Report');
    expect(screen.queryByRole('button', { name: 'Download CSV' })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Report'), 'sign_in_failures');
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeInTheDocument();
  });

  it('queues the CSV as an export and links to it once ready', async () => {
    routes['POST /api/admin/reports/download'] = () => ({
      status: 202,
      body: { export: { id: 'e1', status: 'ready', error: null } },
    });
    renderAt('/admin/reports');
    await userEvent.selectOptions(await screen.findByLabelText('Report'), 'sign_in_failures');
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(await screen.findByRole('link', { name: 'Save CSV' })).toHaveAttribute('href', '/api/admin/exports/e1/download');
  });

  it('shows the server\'s refusal', async () => {
    routes['POST /api/admin/reports/run'] = () => ({
      status: 409,
      body: { type: 'about:blank', title: 'Report refused', status: 409, detail: 'No complete access snapshot yet. Build one under Governance.' },
    });
    renderAt('/admin/reports');
    await userEvent.click(await screen.findByRole('button', { name: 'Run' }));
    expect(await screen.findByText('No complete access snapshot yet. Build one under Governance.')).toBeInTheDocument();
  });
});

describe('ReportsPage, Schedules', () => {
  it('lists schedules with stopped recipients and a suspension', async () => {
    routes['GET /api/admin/reports/schedules'] = () => ({
      body: {
        schedules: [
          {
            id: 's1',
            name: 'Weekly failures',
            report: 'sign_in_failures',
            params: { days: 7 },
            cadence: 'weekly',
            time: '07:00',
            weekday: 1,
            monthDay: null,
            enabled: true,
            owner: { userId: 'u1', login: 'anna', displayName: 'Anna' },
            nextRunAt: '2026-12-07T06:00:00.000Z',
            lastRunAt: null,
            lastRunStatus: null,
            lastRunError: null,
            suspendedAt: '2026-12-05T06:00:00.000Z',
            suspendedReason: 'owner_inactive',
            recipients: [
              { userId: 'u2', login: 'bob', displayName: 'Bob', stoppedAt: '2026-12-05T06:00:00.000Z', stoppedReason: 'forbidden' },
            ],
          },
        ],
      },
    });
    renderAt('/admin/reports?tab=schedules');
    expect(await screen.findByText('Weekly failures')).toBeInTheDocument();
    expect(screen.getByText('Bob (bob) (stopped: no permission)')).toBeInTheDocument();
    expect(
      screen.getByText('Suspended: owner Anna (anna) is deactivated. Save the schedule to take it over.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Schedules run in Europe/Amsterdam')).toBeInTheDocument();
  });

  it('shows an empty list as such', async () => {
    renderAt('/admin/reports?tab=schedules');
    expect(await screen.findByText('No schedules yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New schedule' })).toBeEnabled();
  });
});

describe('ReportResultPage', () => {
  it('offers the download while the reader still has access', async () => {
    routes['GET /api/admin/reports/results/e1'] = () => ({
      body: {
        export: {
          id: 'e1',
          status: 'ready',
          requestedAt: '2026-12-05T06:00:00.000Z',
          expiresAt: '2026-12-08T06:00:00.000Z',
          rowCount: 3,
          truncated: false,
          error: null,
        },
        report: 'orphan_accounts',
        scheduleName: 'Daily orphans',
        allowed: true,
      },
    });
    renderAt('/admin/reports/results/e1');
    expect(await screen.findByText('Schedule "Daily orphans"')).toBeInTheDocument();
    expect(screen.getByText('3 rows')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download CSV' })).toHaveAttribute('href', '/api/admin/exports/e1/download');
  });

  it('refuses the download when access was lost', async () => {
    routes['GET /api/admin/reports/results/e1'] = () => ({
      body: {
        export: { id: 'e1', status: 'ready', requestedAt: '2026-12-05T06:00:00.000Z', expiresAt: null, rowCount: 3, truncated: false, error: null },
        report: 'orphan_accounts',
        scheduleName: null,
        allowed: false,
      },
    });
    renderAt('/admin/reports/results/e1');
    expect(await screen.findByText('No access: your account can no longer export this report.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Download CSV' })).not.toBeInTheDocument());
  });
});

describe('helpers', () => {
  it('drops empty choices and sends days as a number', () => {
    expect(toRequestParams('sign_in_failures', { days: '14' })).toEqual({ days: 14 });
    expect(toRequestParams('access_holders', { systemId: '', resourceId: 'r' })).toEqual({});
    expect(toRequestParams('orphan_accounts', { systemId: '' })).toEqual({});
  });

  it('describes when a schedule runs', () => {
    const t = ((key: string, vars?: Record<string, string>) => `${key}:${JSON.stringify(vars)}`) as never;
    const format = { day: () => 'Monday' } as never;
    expect(describeWhen(t, format, { cadence: 'daily', time: '07:00', weekday: null, monthDay: null })).toBe(
      'reports.when_daily:{"time":"07:00"}',
    );
    expect(describeWhen(t, format, { cadence: 'weekly', time: '07:00', weekday: 1, monthDay: null })).toBe(
      'reports.when_weekly:{"weekday":"Monday","time":"07:00"}',
    );
  });
});
