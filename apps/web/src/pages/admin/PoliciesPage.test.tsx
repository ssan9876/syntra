import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { PoliciesPage } from './PoliciesPage.js';

const policy = {
  fallback: { outcome: 'allow', factorType: null },
  rules: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Finance needs a key',
      enabled: true,
      position: 1,
      outcome: 'require_factor',
      factorType: 'webauthn',
      applicationIds: [],
      groupIds: [],
      contractField: 'department',
      contractValues: ['Finance'],
      ipRanges: [],
      devicePlatforms: [],
      countries: [],
      daysOfWeek: [],
      startMinute: null,
      endMinute: null,
      timezone: null,
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Offsite is refused',
      enabled: true,
      position: 2,
      outcome: 'deny',
      factorType: null,
      applicationIds: [],
      groupIds: [],
      contractField: null,
      contractValues: [],
      ipRanges: ['203.0.113.0/24'],
      devicePlatforms: ['ios', 'android'],
      countries: ['NL'],
      daysOfWeek: [],
      startMinute: null,
      endMinute: null,
      timezone: null,
    },
  ],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status < 400 ? 'application/json' : 'application/problem+json',
    },
  });

const renderPage = () =>
  render(
    <MemoryRouter>
      <PoliciesPage />
    </MemoryRouter>,
  );

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe('PoliciesPage', () => {
  it('lists rules in evaluation order with their position', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(policy)));
    renderPage();

    const rows = await screen.findAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Finance needs a key');
    expect(rows[0]).toHaveTextContent('1');
    expect(rows[1]).toHaveTextContent('Offsite is refused');
  });

  it('shows evaluation order structurally rather than describing it', async () => {
    // This used to assert a sentence in the page header: "The first rule that
    // matches decides. Rules are evaluated top to bottom." The sentence is
    // gone, and what it described was already on the screen — an ORDERED
    // list, each rule carrying its own position, terminating in a row that
    // begins "When no rule matches". A reader who can see a numbered sequence
    // ending in a default does not need to be told it is a sequence.
    //
    // Asserting the structure rather than the prose is also the stronger
    // test: the sentence could have stayed correct while the list silently
    // rendered unordered.
    vi.stubGlobal('fetch', vi.fn(async () => json(policy)));
    renderPage();

    const rows = await screen.findAllByRole('listitem');
    expect(rows[0]!.closest('ol')).not.toBeNull();
    expect(rows[0]).toHaveTextContent('1');
    expect(rows[1]).toHaveTextContent('2');
    expect(screen.getByText(/when no rule matches/i)).toBeInTheDocument();
  });

  it('shows the tenant default as the last resort', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(policy)));
    renderPage();
    expect(await screen.findByText(/when no rule matches/i)).toBeInTheDocument();
  });

  it('summarises a rule conditions in words', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(policy)));
    renderPage();
    expect(await screen.findByText(/department is Finance/i)).toBeInTheDocument();
    expect(screen.getByText(/203\.0\.113\.0\/24/)).toBeInTheDocument();
  });

  it('moves a rule up and sends the whole new order', async () => {
    const fetchSpy = vi.fn(async (url: unknown, init?: RequestInit) =>
      init?.method === 'PUT' ? json(policy) : json(policy),
    );
    vi.stubGlobal('fetch', fetchSpy);
    renderPage();

    await userEvent.click((await screen.findAllByRole('button', { name: /move up/i }))[0]!);

    await waitFor(() => {
      const call = fetchSpy.mock.calls.find(([u]) => String(u).includes('/rules/order'));
      expect(call).toBeDefined();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({
        ruleIds: [
          '22222222-2222-4222-8222-222222222222',
          '11111111-1111-4111-8111-111111111111',
        ],
      });
    });
  });

  it('lists Windows sign-in rules apart, and keeps them in a reorder', async () => {
    const withNegotiate = {
      ...policy,
      routes: [{ id: '44444444-4444-4444-8444-444444444444' }],
      negotiate: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          name: 'Office',
          enabled: true,
          position: 3,
          applicationIds: [],
          ipRanges: ['10.0.0.0/8'],
          devicePlatforms: [],
          countries: [],
          daysOfWeek: [],
          startMinute: null,
          endMinute: null,
          timezone: null,
        },
      ],
    };
    const fetchSpy = vi.fn(async () => json(withNegotiate));
    vi.stubGlobal('fetch', fetchSpy);
    renderPage();

    expect(await screen.findByText('Windows sign-in rules')).toBeInTheDocument();
    expect(screen.getByText('from 10.0.0.0/8')).toBeInTheDocument();

    await userEvent.click((await screen.findAllByRole('button', { name: /move up/i }))[0]!);
    await waitFor(() => {
      const call = (fetchSpy.mock.calls as unknown as Array<[unknown, RequestInit?]>).find(([u]) =>
        String(u).includes('/rules/order'),
      );
      expect(JSON.parse(String(call![1]!.body))).toEqual({
        ruleIds: [
          '22222222-2222-4222-8222-222222222222',
          '11111111-1111-4111-8111-111111111111',
          '44444444-4444-4444-8444-444444444444',
          '55555555-5555-4555-8555-555555555555',
        ],
      });
    });
  });

  it('creates a Windows sign-in rule without contract conditions or an impact check', async () => {
    const fetchSpy = vi.fn(async () => json(policy));
    vi.stubGlobal('fetch', fetchSpy);
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.type(screen.getByLabelText('Name'), 'Office');
    await userEvent.selectOptions(screen.getByLabelText('Outcome'), 'kerberos');
    expect(screen.getByText('Browsers on every network are asked for a Windows ticket.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Contract field')).toBeNull();
    expect(screen.queryByRole('button', { name: /check who this affects/i })).toBeNull();
    await userEvent.type(screen.getByLabelText('Source addresses'), '10.0.0.0/8');
    await userEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() => {
      const call = (fetchSpy.mock.calls as unknown as Array<[unknown, RequestInit?]>).find(
        ([u, init]) => String(u).endsWith('/policy/rules') && init?.method === 'POST',
      );
      expect(JSON.parse(String(call![1]!.body))).toMatchObject({
        name: 'Office',
        outcome: 'kerberos',
        factorType: null,
        ipRanges: ['10.0.0.0/8'],
        contractField: null,
        contractValues: [],
      });
    });
  });

  it('reports how many users a rule would affect before it is saved', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) =>
        String(url).includes('/rules/impact')
          ? json({
              totalActiveUsers: 40,
              matchedUsers: 12,
              usersNeedingEnrolment: 9,
              unevaluatedConditions: [],
            })
          : json(policy),
      ),
    );
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.type(screen.getByLabelText(/name/i), 'Everyone needs a factor');
    await userEvent.click(screen.getByRole('button', { name: /check who this affects/i }));

    expect(await screen.findByText(/matches 12 of 40 active users/i)).toBeInTheDocument();
    expect(screen.getByText(/9 must enrol at next sign-in/i)).toBeInTheDocument();
  });

  it('says which conditions the count could not include', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) =>
        String(url).includes('/rules/impact')
          ? json({
              totalActiveUsers: 40,
              matchedUsers: 40,
              usersNeedingEnrolment: 40,
              unevaluatedConditions: ['source address'],
            })
          : json(policy),
      ),
    );
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.type(screen.getByLabelText(/name/i), 'Offsite');
    await userEvent.click(screen.getByRole('button', { name: /check who this affects/i }));

    expect(await screen.findByText(/upper bound: source address/i)).toBeInTheDocument();
  });

  it('reports a rejected rule with the server message attached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) =>
        init?.method === 'POST'
          ? json(
              {
                status: 400,
                title: 'Invalid policy rule',
                detail: 'ipRanges holds something that is not an address or CIDR: 10.0.0.0/33',
              },
              400,
            )
          : json(policy),
      ),
    );
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.type(screen.getByLabelText(/name/i), 'Bad rule');
    await userEvent.type(screen.getByLabelText(/addresses/i), '10.0.0.0/33');
    await userEvent.click(screen.getByRole('button', { name: /save rule/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/not an address or CIDR/i);
  });
  /**
   * `remove()` had no catch, so a refusal was an unhandled rejection and the
   * button read as broken. `move()` was the same shape and worse in
   * consequence: rule ORDER decides which rule wins, so a reorder that
   * silently did not happen leaves the administrator believing a different
   * rule is in force than the one that is.
   */
  it('reports a refused removal instead of appearing to do nothing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) =>
        init?.method === 'DELETE'
          ? json(
              {
                type: 'https://syntra.dev/problems/forbidden',
                title: 'Forbidden',
                status: 403,
                detail: 'Requires policy.manage',
              },
              403,
            )
          : json(policy),
      ),
    );
    renderPage();

    await userEvent.click((await screen.findAllByRole('button', { name: 'Remove' }))[0]!);
    expect(await screen.findByText('Requires policy.manage')).toBeInTheDocument();
  });

  it('reads a device and country rule back in words', async () => {
    // A rule is only auditable if somebody can read what it does without
    // reconstructing it from the form that made it — and the stored values
    // are `ios` and `NL`, which are not what anybody calls those things.
    vi.stubGlobal('fetch', vi.fn(async () => json(policy)));
    renderPage();

    expect(await screen.findByText(/iPhone & iPad or Android/)).toBeInTheDocument();
    expect(screen.getByText(/Netherlands/)).toBeInTheDocument();
  });

  it('sends the devices as a list, chosen by pressing them', async () => {
    const spy = vi.fn(async (url: unknown, _init?: RequestInit) =>
      String(url).includes('/impact')
        ? json({
            matchedUsers: 1,
            totalActiveUsers: 3,
            usersNeedingEnrolment: 0,
            unevaluatedConditions: [],
          })
        : json(policy),
    );
    vi.stubGlobal('fetch', spy);
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.click(screen.getByRole('button', { name: 'Android' }));
    await userEvent.click(screen.getByRole('button', { name: /check who this affects/i }));

    await waitFor(() => {
      const call = spy.mock.calls.find(([u]) => String(u).includes('/impact'));
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]!.body))).toMatchObject({
        devicePlatforms: ['android'],
      });
    });
  });

  it('presses a device off again', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(policy)));
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    const android = screen.getByRole('button', { name: 'Android' });
    await userEvent.click(android);
    expect(android).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(android);
    expect(android).toHaveAttribute('aria-pressed', 'false');
    // The state of the control, said in the same place the reader is looking.
    // The difference between a rule matching everybody and one matching
    // nobody is otherwise invisible.
    expect(screen.getByText('Any device')).toBeInTheDocument();
  });

  it('warns that a deny rule on a device is a deny anybody can walk past', async () => {
    // A user agent is a string the client chooses. Requiring a second factor
    // of phones is reasonable; refusing them outright reads as a control and
    // is not one, and the page has to say so where the choice is made.
    vi.stubGlobal('fetch', vi.fn(async () => json(policy)));
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.click(screen.getByRole('button', { name: 'Android' }));
    expect(screen.queryByText(/easily spoofed/i)).toBeNull();

    await userEvent.selectOptions(screen.getByLabelText("Outcome"), 'deny');
    expect(await screen.findByText(/easily spoofed/i)).toBeInTheDocument();
  });

  it('picks a country by name and shows it as a removable chip', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(policy)));
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.selectOptions(screen.getByLabelText('Countries'), 'NL');
    const chip = screen.getByRole('button', { name: /Remove Netherlands/i });
    expect(chip).toBeInTheDocument();
    await userEvent.click(chip);
    expect(screen.queryByRole('button', { name: /Remove Netherlands/i })).toBeNull();
  });
});
describe('the new-rule form', () => {
  it('labels the impact figure out of date as soon as the rule changes', async () => {
    // The count sits beside the fields it was computed from. Read after the
    // address range was widened, "matches 12 of 40" describes a rule that no
    // longer exists — so it is marked, not silently left standing.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) =>
        String(url).includes('/rules/impact')
          ? json({
              totalActiveUsers: 40,
              matchedUsers: 12,
              usersNeedingEnrolment: 0,
              unevaluatedConditions: [],
            })
          : json(policy),
      ),
    );
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.type(screen.getByLabelText('Name'), 'Everyone');
    await userEvent.click(screen.getByRole('button', { name: /check who this affects/i }));
    await screen.findByText(/matches 12 of 40 active users/i);
    expect(screen.queryByText('Out of date')).toBeNull();

    await userEvent.type(screen.getByLabelText('Source addresses'), '10.0.0.0/8');

    expect(screen.getByText('Out of date')).toBeInTheDocument();
    // The old figure stays readable while they decide whether to check again.
    expect(screen.getByText(/matches 12 of 40 active users/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it('summarises a field refusal at the top and links it to the field', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) =>
        init?.method === 'POST'
          ? json(
              {
                status: 400,
                title: 'Validation failed',
                errors: [{ path: 'ipRanges.0', message: 'not an address or CIDR' }],
              },
              400,
            )
          : json(policy),
      ),
    );
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /add a rule/i }));
    await userEvent.type(screen.getByLabelText('Name'), 'Bad rule');
    await userEvent.type(screen.getByLabelText('Source addresses'), '10.0.0.0/33');
    await userEvent.click(screen.getByRole('button', { name: /save rule/i }));

    // The list index is dropped from the path, so the message lands on the
    // box the list is typed into — and the summary names that box.
    const link = await screen.findByRole('button', {
      name: 'Source addresses: not an address or CIDR',
    });
    expect(screen.getByLabelText('Source addresses')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.click(link);
    expect(screen.getByLabelText('Source addresses')).toHaveFocus();
  });
});
