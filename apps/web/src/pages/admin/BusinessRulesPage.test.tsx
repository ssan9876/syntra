import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { BusinessRulesPage } from './BusinessRulesPage.js';

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const RULE = {
  id: 'r1',
  name: 'Finance staff',
  description: null,
  condition: { field: 'contract.department', op: 'equals', value: 'Finance' },
  grantsAccount: true,
  enabled: true,
  entitlements: [{ entitlementId: 'e1' }],
};

const ENTITLEMENT = {
  id: 'e1',
  displayName: 'Finance',
  status: 'present',
  holderCount: 12,
};

const IMPACT = {
  matchedPersons: 3,
  totalPersons: 40,
  wouldGrant: 3,
  wouldRevoke: 0,
  sample: [{ personId: 'p1', displayName: 'Anna Novak' }],
};

function mockFetch(options: {
  rules?: unknown[];
  entitlements?: unknown[];
  impact?: unknown;
  impactFails?: boolean;
  enforcementMode?: 'additive' | 'authoritative';
  impactResponse?: () => Promise<Response>;
}) {
  const rules = options.rules ?? [];
  const entitlements = options.entitlements ?? [ENTITLEMENT];
  const impact = options.impact ?? IMPACT;
  return vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const path = String(input);
    if (path.endsWith('/rules/impact'))
      return options.impactResponse?.() ?? Promise.resolve(
        options.impactFails
          ? json({ title: 'Internal Server Error', status: 500 }, 500)
          : json(impact),
      );
    if (path.endsWith('/entitlements'))
      return Promise.resolve(json({ entitlements }));
    if (path.endsWith('/rules')) return Promise.resolve(json({ rules }));
    // The target itself. This screen's standing reassurance is only true under
    // one of the two enforcement modes, so it has to read which one this is.
    if (/\/targets\/[^/]+$/.test(path))
      return Promise.resolve(
        json({ enforcementMode: options.enforcementMode ?? 'additive' }),
      );
    return Promise.resolve(json({}));
  });
}

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/admin/targets/t1/rules']}>
      <Link to="/admin/targets/t2/rules">Other target</Link>
      <Routes>
        <Route path="/admin/targets/:id/rules" element={<BusinessRulesPage />} />
      </Routes>
    </MemoryRouter>,
  );

const bodyOfLastPost = (mock: ReturnType<typeof mockFetch>, suffix: string) => {
  const call = mock.mock.calls
    .filter(([input]) => String(input).endsWith(suffix))
    .at(-1);
  return JSON.parse(String((call![1] as RequestInit).body));
};

beforeEach(() => vi.restoreAllMocks());

describe('BusinessRulesPage', () => {
  it('requires impact review for a new rule on an authoritative target', async () => {
    mockFetch({ enforcementMode: 'authoritative' });
    renderPage();
    await screen.findByText(/adding a rule can also remove access/);
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    await screen.findByText('People matched');
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeEnabled();
  });

  it('cannot restore a deletion confirmation after the operator starts editing', async () => {
    let finish!: (response: Response) => void;
    mockFetch({ rules: [RULE], impactResponse: () => new Promise((resolve) => { finish = resolve; }) });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await act(async () => finish(json(IMPACT)));
    expect(screen.queryByRole('button', { name: 'Delete this rule' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Preview impact' })).toBeEnabled();
  });

  it('discards a delayed impact when moving to another target', async () => {
    let finish!: (response: Response) => void;
    mockFetch({ impactResponse: () => new Promise((resolve) => { finish = resolve; }) });
    renderPage();
    await screen.findByText('Finance');
    await userEvent.type(screen.getByLabelText('Name'), 'Old target draft');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    await userEvent.click(screen.getByRole('link', { name: 'Other target' }));
    await screen.findByText('Finance');
    await act(async () => finish(json(IMPACT)));
    expect(screen.queryByText('People matched')).toBeNull();
    expect(screen.getByLabelText('Name')).toHaveValue('');
  });

  it('does not let an obsolete impact release the loading guard on a newer request', async () => {
    const finish: ((response: Response) => void)[] = [];
    mockFetch({ impactResponse: () => new Promise((resolve) => { finish.push(resolve); }) });
    renderPage();
    await screen.findByText('Finance');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    await userEvent.type(screen.getByLabelText('Value'), 'New value');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    await act(async () => finish[0]!(json(IMPACT)));
    expect(screen.getByRole('button', { name: 'Preview impact' })).toBeDisabled();
    expect(screen.queryByText('People matched')).toBeNull();
    await act(async () => finish[1]!(json({ ...IMPACT, wouldRevoke: 9 })));
    expect(await screen.findByText('9 holdings would be removed')).toBeVisible();
  });

  it.each(['Name', 'Value', 'Enabled', 'Finance'])('clears impact after editing %s', async (label) => {
    mockFetch({});
    renderPage();
    await screen.findByText('Finance');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    expect(await screen.findByText('People matched')).toBeVisible();
    if (label === 'Enabled' || label === 'Finance') await userEvent.click(screen.getByLabelText(label));
    else await userEvent.type(screen.getByLabelText(label), 'x');
    expect(screen.queryByText('People matched')).toBeNull();
  });

  it.each([false, true])('ignores an in-flight impact after editing (failure=%s)', async (fails) => {
    let finish!: (response: Response) => void;
    mockFetch({ impactResponse: () => new Promise((resolve) => { finish = resolve; }) });
    renderPage();
    await screen.findByText('Finance');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    await userEvent.type(screen.getByLabelText('Value'), 'New value');
    await act(async () => finish(fails
      ? json({ title: 'Old draft failed', status: 500 }, 500)
      : json(IMPACT)));
    expect(screen.queryByText('People matched')).toBeNull();
    expect(screen.queryByText('Old draft failed')).toBeNull();
    expect(screen.getByRole('button', { name: 'Preview impact' })).toBeEnabled();
  });

  it('requires a fresh impact before saving edits to an existing rule', async () => {
    mockFetch({ rules: [RULE] });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    await screen.findByText('People matched');
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeEnabled();
    await userEvent.click(screen.getByLabelText('Finance'));
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeDisabled();
  });

  it('sends a bare leaf for an operator that takes no value', async () => {
    // `isEmpty` and `isNotEmpty` are the only two leaves with no `value`, and
    // sending one anyway is refused by the closed schema.
    const fetchMock = mockFetch({});
    renderPage();

    await screen.findByText('Finance');
    await userEvent.type(screen.getByLabelText('Name'), 'No department');
    await userEvent.selectOptions(screen.getByLabelText('Test'), 'isEmpty');
    // The value box is gone with it: a box that cannot be sent is a box that
    // gets filled in and silently dropped.
    expect(screen.queryByLabelText('Value')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    expect(bodyOfLastPost(fetchMock, '/rules/impact').condition).toEqual({
      field: 'contract.department',
      op: 'isEmpty',
    });
  });

  it('sends a list for a list operator and a number for a numeric one', async () => {
    const fetchMock = mockFetch({});
    renderPage();

    await screen.findByText('Finance');
    await userEvent.selectOptions(screen.getByLabelText('Test'), 'in');
    await userEvent.type(screen.getByLabelText('Value'), 'Care, Learning');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    expect(bodyOfLastPost(fetchMock, '/rules/impact').condition).toEqual({
      field: 'contract.department',
      op: 'in',
      value: ['Care', 'Learning'],
    });

    await userEvent.selectOptions(screen.getByLabelText('Field'), 'contract.fte');
    await userEvent.selectOptions(screen.getByLabelText('Test'), 'greaterThan');
    await userEvent.clear(screen.getByLabelText('Value'));
    await userEvent.type(screen.getByLabelText('Value'), '0.5');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    // A number, not the string the box holds: the numeric leaf is typed, and
    // `"0.5" > 0.5` is a comparison the evaluator declines.
    expect(bodyOfLastPost(fetchMock, '/rules/impact').condition).toEqual({
      field: 'contract.fte',
      op: 'greaterThan',
      value: 0.5,
    });
  });

  it('leads with the revocations when an edit would take access away', async () => {
    // The fifth appearance of the empty-set defect on this slice was
    // `previewRuleImpact` reporting "revokes 0" for emptying a rule's
    // entitlement list — the single edit that revokes everything. The number
    // is right now; this is the screen refusing to render it quietly.
    mockFetch({ impact: { ...IMPACT, wouldGrant: 0, wouldRevoke: 12 } });
    renderPage();

    await screen.findByText('Finance');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));

    expect(
      await screen.findByText('12 holdings would be removed'),
    ).toBeVisible();
  });

  it('says nothing alarming when an edit revokes nothing', async () => {
    mockFetch({});
    renderPage();

    await screen.findByText('Finance');
    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));

    expect(await screen.findByText('People matched')).toBeVisible();
    expect(screen.queryByText(/would be removed/)).toBeNull();
  });

  it('marks an entitlement the catalog can no longer see', async () => {
    // A rule naming a missing entitlement makes every person it is evaluated
    // against unprocessable, and that is not something to discover from a run.
    mockFetch({
      entitlements: [{ ...ENTITLEMENT, status: 'missing' }],
    });
    renderPage();

    expect(await screen.findByText(/missing:/)).toBeVisible();
  });

  it('shows each Entra group kind, what cannot be granted here, and a refused write', async () => {
    mockFetch({
      entitlements: [
        { ...ENTITLEMENT, groupKind: 'security', hasGroupMembers: true },
        {
          id: 'e2',
          displayName: 'All Nurses',
          status: 'present',
          holderCount: 4,
          groupKind: 'security',
          membershipKind: 'dynamic',
          manageable: false,
          unmanageableReason: 'dynamic membership group, whose members Entra sets from a rule',
        },
        {
          id: 'e3',
          displayName: 'Helpdesk Admins',
          status: 'present',
          holderCount: 0,
          groupKind: 'security',
          roleAssignable: true,
          writeRefusal: 'Helpdesk Admins is a role-assignable group. The app registration lacks RoleManagement.ReadWrite.Directory. Grant admin consent for it.',
        },
      ],
    });
    renderPage();

    expect(await screen.findByText('Security · Contains groups')).toBeVisible();
    expect(screen.getByText('Security · Dynamic')).toBeVisible();
    expect(
      screen.getByText(/Cannot be granted here: dynamic membership group, whose members Entra sets from a rule/),
    ).toBeVisible();
    expect(screen.getByText('Security · Role-assignable')).toBeVisible();
    expect(screen.getByText(/Refused: Helpdesk Admins is a role-assignable group/)).toBeVisible();
  });

  it('says the catalog is empty, and offers the control that fills it', async () => {
    // The empty case again: a target created a minute ago has no catalog, and
    // until this page grew a refresh button it told people to do something the
    // console could not do.
    mockFetch({ entitlements: [] });
    renderPage();

    expect(
      await screen.findByText(/No entitlements yet/),
    ).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'Refresh entitlement catalog' }),
    ).toBeVisible();
  });

  it('does not promise that adding a rule never removes access on an authoritative target', async () => {
    // `remitFor` is every entitlement named by an enabled rule for this target,
    // and under `authoritative` `reconcile.ts` proposes revoking an in-remit
    // entitlement from every holder Provision did not grant it to. So naming a
    // group in a new rule is exactly what takes it away from everybody holding
    // it for another reason.
    mockFetch({ enforcementMode: 'authoritative' });
    renderPage();

    expect(
      await screen.findByText(/adding a rule can also remove access/),
    ).toBeVisible();
    expect(screen.queryByText(/never removes access/)).toBeNull();
  });

  it('shows no removal warning on an additive target', async () => {
    mockFetch({ enforcementMode: 'additive' });
    renderPage();

    await screen.findByText('Finance');
    expect(screen.queryByText(/can also remove access/)).toBeNull();
  });

  it('will not delete a rule without saying what the delete revokes', async () => {
    // The next run revokes every entitlement this rule ever granted:
    // `reconcile.ts` keeps a holding Provision granted inside `heldWithinRemit`
    // even once the rule that asked for it is gone. This screen already had the
    // warning and showed it on the *edit* path, which is the less destructive
    // of the two.
    const fetchMock = mockFetch({
      rules: [RULE],
      impact: { ...IMPACT, wouldGrant: 0, wouldRevoke: 12 },
    });
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    expect(await screen.findByText(/12 holdings would be/)).toBeVisible();
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBe(false);

    await userEvent.click(
      screen.getByRole('button', { name: 'Delete this rule' }),
    );
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBe(true);
  });

  it('asks the impact endpoint what this rule alone granted', async () => {
    // Modelled as "this rule grants nothing": `previewRuleImpact` counts a
    // holding it granted as revoked once the rule stops naming its entitlement,
    // so an empty `entitlementIds` is exactly the set the delete gives up.
    const fetchMock = mockFetch({ rules: [RULE] });
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await screen.findByText(/holdings would be removed|holding would be removed/);

    const body = bodyOfLastPost(fetchMock, '/rules/impact');
    expect(body.id).toBe('r1');
    expect(body.entitlementIds).toEqual([]);
    expect(body.condition).toEqual(RULE.condition);
  });

  it('prevents deletion when the impact could not be worked out', async () => {
    // Not knowing the number is a reason to be more careful, not a reason to
    // skip the question.
    const fetchMock = mockFetch({ rules: [RULE], impactFails: true });
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    expect(
      await screen.findByText(/Impact unknown/),
    ).toBeVisible();
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBe(false);
    expect(screen.getByRole('button', { name: 'Delete this rule' })).toBeDisabled();
  });

  it('claims nothing about this target before the server has answered', async () => {
    // The first paint used to assert that the target had no rules and an empty
    // entitlement catalog, and invite an LDAP refresh nobody needed.
    mockFetch({ rules: [RULE] });
    renderPage();

    expect(screen.queryByText('No rules yet')).toBeNull();
    expect(screen.queryByText(/No entitlements yet/)).toBeNull();

    expect(await screen.findByText('Finance staff')).toBeVisible();
  });

  it('shows a compound condition in full, not the opaque placeholder', async () => {
    mockFetch({
      rules: [
        {
          ...RULE,
          condition: {
            all: [
              { field: 'contract.department', op: 'equals', value: 'Finance' },
              { field: 'contract.fte', op: 'greaterThan', value: 0.5 },
            ],
          },
        },
      ],
    });
    renderPage();

    await screen.findByText('Finance staff');
    // The description sits in a `<p>` alongside " — grants an account, N
    // entitlements", all as sibling text within the same element, so it is
    // never the WHOLE text of any one node and a `getByText` exact or
    // regex match against a single element is the wrong tool here.
    expect(document.body.textContent).toContain(
      '(Department is Finance) AND (FTE is greater than 0.5)',
    );
    expect(document.body.textContent).not.toContain('a compound condition');
  });

  it('builds a 2-level AND rule entirely through the editor and saves the correct JSON', async () => {
    const fetchMock = mockFetch({});
    renderPage();

    await screen.findByText('Finance');
    await userEvent.type(screen.getByLabelText('Name'), 'Finance and part-time');
    await userEvent.click(screen.getByRole('button', { name: 'Group with AND' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add condition' }));

    const values = screen.getAllByLabelText('Value');
    await userEvent.type(values[0]!, 'Finance');
    await userEvent.type(values[1]!, 'Sales');

    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    // Not `bodyOfLastPost`: a successful save calls `reload()`, which issues
    // its own GET to this same `/rules` suffix immediately afterwards, so the
    // last call ending in `/rules` is that GET, not the PUT this test means to
    // inspect. Filtered on method instead.
    const put = await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([input, init]) =>
          String(input).endsWith('/rules') &&
          (init as RequestInit | undefined)?.method === 'PUT',
      );
      if (!call) throw new Error('no PUT to /rules yet');
      return call;
    });
    const body = JSON.parse(String((put[1] as RequestInit).body));
    expect(body.condition).toEqual({
      all: [
        { field: 'contract.department', op: 'equals', value: 'Finance' },
        { field: 'contract.department', op: 'equals', value: 'Sales' },
      ],
    });
  });

  it('loads a stored rule back into the editor, entitlements and all', async () => {
    mockFetch({
      rules: [
        {
          id: 'r1',
          name: 'Finance staff',
          description: null,
          condition: {
            field: 'contract.department',
            op: 'in',
            value: ['Care', 'Learning'],
          },
          grantsAccount: true,
          enabled: false,
          entitlements: [{ entitlementId: 'e1' }],
        },
      ],
    });
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));

    expect(screen.getByLabelText('Name')).toHaveValue('Finance staff');
    expect(screen.getByLabelText('Test')).toHaveValue('in');
    // The list comes back as the comma-separated text it was typed as, not as
    // `Care,Learning` run together or as `[object Object]`.
    expect(screen.getByLabelText('Value')).toHaveValue('Care, Learning');
    expect(screen.getByLabelText(/Finance/)).toBeChecked();
    expect(screen.getByLabelText(/^Enabled/)).not.toBeChecked();
  });

  it('opens a suggested rule from Governance as an unsaved draft', async () => {
    const fetchMock = mockFetch({});
    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: '/admin/targets/t1/rules',
            state: {
              rulePrefill: {
                name: 'Finance',
                condition: { all: [{ field: 'contract.department', op: 'equals', value: 'Finance' }] },
                entitlementIds: ['e1'],
                grantsAccount: true,
              },
            },
          },
        ]}
      >
        <Routes>
          <Route path="/admin/targets/:id/rules" element={<BusinessRulesPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByLabelText('Name')).toHaveValue('Finance');
    expect(screen.getByLabelText('Value')).toHaveValue('Finance');
    expect(await screen.findByLabelText(/Finance/, { selector: 'input[type=checkbox]' })).toBeChecked();
    // Nothing is saved by opening it.
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('says the impact is out of date after an edit, beside the Save it gates', async () => {
    mockFetch({ rules: [RULE] });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    // Why Save is disabled, said beside it.
    expect(screen.getByText('Preview before saving')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    await screen.findByText('People matched');
    expect(screen.getByText('Current')).toBeVisible();

    await userEvent.type(screen.getByLabelText('Value'), 'x');
    expect(screen.queryByText('People matched')).toBeNull();
    expect(screen.getByText('Out of date — run again')).toBeVisible();
    expect(screen.getByText('Preview out of date')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeDisabled();
  });

  it('puts a refused rule name in a summary that links to the field', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const path = String(input);
      if (init?.method === 'PUT')
        return Promise.resolve(
          json(
            {
              title: 'Validation failed',
              status: 400,
              errors: [{ path: 'name', message: 'is already used by another rule' }],
            },
            400,
          ),
        );
      if (path.endsWith('/entitlements')) return Promise.resolve(json({ entitlements: [ENTITLEMENT] }));
      if (path.endsWith('/rules')) return Promise.resolve(json({ rules: [] }));
      return Promise.resolve(json({ enforcementMode: 'additive' }));
    });
    renderPage();
    await screen.findByText('Finance');
    await userEvent.type(screen.getByLabelText('Name'), 'Finance staff');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await userEvent.click(
      await screen.findByRole('button', { name: 'Name: is already used by another rule' }),
    );
    expect(screen.getByLabelText('Name')).toHaveFocus();
  });
});
