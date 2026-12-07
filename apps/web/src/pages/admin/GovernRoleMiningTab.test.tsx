import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { GovernRoleMiningTab, type Suggestion } from './GovernRoleMiningTab.js';

const granted = new Set<string>();

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  useCan: () => (permission: string) => granted.has(permission),
}));

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  }) as never;

const BASE = '/api/admin/govern/role-mining';

const suggestion = (over: Partial<Suggestion> = {}): Suggestion => ({
  id: 's-1',
  kind: 'businessRule',
  systemId: 't-1',
  systemName: 'AD',
  conditionKey: 'contract.department=finance',
  condition: { all: [{ field: 'contract.department', op: 'equals', value: 'Finance' }] },
  matchCount: 12,
  resources: [
    {
      resourceKind: 'targetEntitlement',
      resourceId: 'e-1',
      resourceName: 'fin-read',
      holders: 11,
      via: { rule: 0, request: 0, direct: 6, source: 0, unexplained: 5 },
      unknown: 0,
      lacking: 1,
      confidence: 11 / 12,
      privileged: false,
    },
  ],
  gainCount: 1,
  confidence: 11 / 12,
  sodConflicts: [],
  privileged: false,
  blockedReason: null,
  ...over,
});

let suggestions: Suggestion[];
let calls: { method: string; url: string; body?: string }[];

beforeEach(() => {
  vi.restoreAllMocks();
  granted.clear();
  calls = [];
  suggestions = [suggestion()];
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url === BASE) {
      const run = {
        id: 'r-1',
        status: 'complete',
        createdAt: '2026-12-05T10:00:00.000Z',
        finishedAt: '2026-12-05T10:01:00.000Z',
        snapshotAsOf: '2026-12-05T02:00:00.000Z',
        populationCount: 85,
        suppressedCount: 0,
        error: null,
      };
      return Promise.resolve(
        json({
          settings: { minGroupSize: 10, minConfidencePercent: 80, minSupport: 5, includePairs: true, runAfterSnapshot: false },
          latestRun: run,
          run,
          suggestions,
        }),
      );
    }
    if (url === `${BASE}/dismissals`) return Promise.resolve(json({ dismissals: [] }));
    if (url === `${BASE}/suggestions/s-1/open` && method === 'POST') {
      return Promise.resolve(
        json({
          prefill: {
            kind: 'businessRule',
            targetSystemId: 't-1',
            name: 'Finance',
            condition: suggestion().condition,
            entitlementIds: ['e-1'],
            grantsAccount: true,
          },
        }),
      );
    }
    if (url === `${BASE}/suggestions/s-1/dismiss` && method === 'POST') return Promise.resolve(json({ dismissed: 1 }));
    return Promise.reject(new Error(`unmocked fetch: ${method} ${url}`));
  }) as never);
});

function RulesPage() {
  const location = useLocation();
  return <pre data-testid="state">{JSON.stringify(location.state)}</pre>;
}

const renderTab = () =>
  render(
    <MemoryRouter initialEntries={['/admin/govern']}>
      <Routes>
        <Route path="/admin/govern" element={<GovernRoleMiningTab />} />
        <Route path="/admin/targets/:id/rules" element={<RulesPage />} />
      </Routes>
    </MemoryRouter>,
  );

describe('GovernRoleMiningTab', () => {
  it('shows the condition, the holders by how they got it, and who would gain access', async () => {
    granted.add('govern.read');
    renderTab();
    expect(await screen.findByText('Department is Finance')).toBeInTheDocument();
    expect(screen.getByText('11 of 12')).toBeInTheDocument();
    expect(screen.getByText('direct grant 6 · unexplained 5')).toBeInTheDocument();
    expect(screen.getByText(/1 would gain access/)).toBeInTheDocument();
    // A reader without govern.manage or the editor's permission gets neither action.
    expect(screen.queryByRole('button', { name: 'Create rule' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Run analysis' })).toBeNull();
  });

  it('opens the rule editor prefilled with Create rule', async () => {
    granted.add('govern.read').add('provision.manage');
    renderTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Create rule' }));
    const state = JSON.parse((await screen.findByTestId('state')).textContent ?? 'null');
    expect(state).toEqual({
      rulePrefill: {
        name: 'Finance',
        condition: suggestion().condition,
        entitlementIds: ['e-1'],
        grantsAccount: true,
      },
    });
  });

  it('offers no Create rule for an SoD conflict and names the rule', async () => {
    granted.add('govern.read').add('provision.manage');
    suggestions = [
      suggestion({
        blockedReason: 'sod_conflict',
        sodConflicts: [{ ruleId: 'r-1', ruleName: 'Raise and approve', severity: 'high', resourceId: 'e-1', people: 1 }],
      }),
    ];
    renderTab();
    expect(await screen.findByText(/Not offered: breaks a segregation-of-duties rule/)).toBeInTheDocument();
    expect(screen.getByText(/Raise and approve/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create rule' })).toBeNull();
  });

  it('dismisses with a reason', async () => {
    granted.add('govern.read').add('govern.manage');
    renderTab();
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await userEvent.type(screen.getByLabelText('Reason'), 'Granted per person.');
    const dialogButtons = screen.getAllByRole('button', { name: 'Dismiss' });
    await userEvent.click(dialogButtons[dialogButtons.length - 1]!);
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        method: 'POST',
        url: `${BASE}/suggestions/s-1/dismiss`,
        body: JSON.stringify({ reason: 'Granted per person.' }),
      }),
    );
  });
});
