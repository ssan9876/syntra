import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@syntra/ui';
import { SettingsSignInTab } from './SettingsSignInTab.js';

const settings = {
  name: 'Acme Care',
  slug: 'acme',
  primaryDomain: 'acme.localhost',
  additionalDomains: [] as string[],
  adminMfaRequired: false,
  selfEnrolmentEnabled: true,
  welcomeEmailEnabled: false,
  passwordMinLength: 12,
  breachedPasswordCheck: 'off',
  breachedPasswordUnavailable: 'allow',
  breachedPasswordSignInCheck: false,
  lockoutThreshold: 0,
  lockoutWindowMinutes: 15,
  lockoutDurationMinutes: 15,
  portalSessionIdleMinutes: 60,
  portalSessionAbsoluteMinutes: 720,
  adminSessionIdleMinutes: 15,
  adminSessionAbsoluteMinutes: 120,
  adminWebauthnRequired: false,
  webauthnAvailable: true,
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
      <ToastProvider>
        <SettingsSignInTab />
      </ToastProvider>
    </MemoryRouter>,
  );

let calls: { url: string; init?: RequestInit }[];

beforeEach(() => {
  calls = [];
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const stub = (
  handler: (url: string, init?: RequestInit) => Response = () => json(settings),
) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), ...(init ? { init } : {}) });
      return handler(String(url), init);
    }),
  );
};

/**
 * The primary-domain field, loaded and then set to `value` in one step.
 *
 * TWO harness traps live here, and every test that types into this field has
 * to avoid both.
 *
 * The field renders as soon as `data` exists, but the effect that copies
 * `data` into form state runs after that render — so an edit made in between
 * is overwritten a moment later, and the test fails claiming the page ignored
 * it. Waiting for the loaded value first closes that window. (The symptom is
 * a value like `acme.localhostmoved.example.com`: the clear landed on an empty
 * field, the effect then filled it, and the typing appended.)
 *
 * And `userEvent.clear` empties a controlled input's DOM node without React
 * seeing an onChange, so the component keeps the old value and the form posts
 * it — a property of the harness, not of the page. `fireEvent.change` is what
 * a controlled input actually responds to.
 *
 * Both were found the expensive way: as an intermittent failure that passed on
 * re-run. Anything typing into this field goes through here.
 */
async function setDomain(value: string): Promise<HTMLInputElement> {
  const field = (await screen.findByLabelText('Primary domain')) as HTMLInputElement;
  await waitFor(() => expect(field.value).toBe(settings.primaryDomain));
  fireEvent.change(field, { target: { value } });
  await waitFor(() => expect(field.value).toBe(value));
  return field;
}

describe('SettingsSignInTab', () => {
  it('shows the settings the chokepoint actually reads', async () => {
    stub();
    renderPage();

    expect(
      await screen.findByRole('checkbox', { name: /second factor for the console/i }),
    ).not.toBeChecked();
    expect(
      screen.getByRole('checkbox', { name: /enrol their own second factor/i }),
    ).toBeChecked();
    expect(screen.getByLabelText(/minimum password length/i)).toHaveValue(12);
  });

  it('keeps the breached-password options hidden while the check is off', async () => {
    stub();
    renderPage();

    expect(await screen.findByLabelText(/against leaked passwords/i)).toHaveValue('off');
    expect(screen.queryByLabelText(/list cannot be reached/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /also check at sign-in/i })).not.toBeInTheDocument();
  });

  it('saves the breached-password check with its two options', async () => {
    stub();
    renderPage();

    const mode = await screen.findByLabelText(/against leaked passwords/i);
    await waitFor(() => expect(screen.getByLabelText(/minimum password length/i)).toHaveValue(12));
    await userEvent.selectOptions(mode, 'online');
    await userEvent.selectOptions(screen.getByLabelText(/list cannot be reached/i), 'refuse');
    expect(screen.getByText(/no password can be set while the list is unreachable/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: /also check at sign-in/i }));
    await userEvent.click(screen.getByRole('button', { name: /save settings/i }));

    await waitFor(() => {
      const put = calls.find((c) => c.init?.method === 'PUT');
      expect(put).toBeDefined();
      expect(JSON.parse(String(put!.init!.body))).toMatchObject({
        breachedPasswordCheck: 'online',
        breachedPasswordUnavailable: 'refuse',
        breachedPasswordSignInCheck: true,
      });
    });
  });

  it('shows the server refusal for an offline list that is not installed', async () => {
    const detail = 'No offline list is installed. Set BREACHED_PASSWORDS_FILE on the server, then save.';
    stub((_url, init) =>
      init?.method === 'PUT'
        ? json(
            {
              type: 'https://syntra.dev/problems/breached-passwords-file-missing',
              title: 'Offline list not installed',
              status: 409,
              detail,
              errors: [{ path: 'breachedPasswordCheck', message: detail }],
            },
            409,
          )
        : json(settings),
    );
    renderPage();

    const mode = await screen.findByLabelText(/against leaked passwords/i);
    await waitFor(() => expect(screen.getByLabelText(/minimum password length/i)).toHaveValue(12));
    await userEvent.selectOptions(mode, 'offline');
    await userEvent.click(screen.getByRole('button', { name: /save settings/i }));

    expect((await screen.findAllByText(/BREACHED_PASSWORDS_FILE/)).length).toBeGreaterThan(0);
  });

  it('saves the change the README told the operator to make', async () => {
    stub();
    renderPage();

    await userEvent.click(
      await screen.findByRole('checkbox', { name: /second factor for the console/i }),
    );
    await userEvent.click(screen.getByRole('button', { name: /save settings/i }));

    await waitFor(() => {
      const put = calls.find((c) => c.init?.method === 'PUT');
      expect(put).toBeDefined();
      expect(JSON.parse(String(put!.init!.body))).toMatchObject({
        adminMfaRequired: true,
        selfEnrolmentEnabled: true,
      });
    });
  });

  it('saves the welcome email setting', async () => {
    stub();
    renderPage();

    await userEvent.click(
      await screen.findByRole('checkbox', { name: /password setup link at their personal email/i }),
    );
    await userEvent.click(screen.getByRole('button', { name: /save settings/i }));

    await waitFor(() => {
      const put = calls.find((c) => c.init?.method === 'PUT');
      expect(put).toBeDefined();
      expect(JSON.parse(String(put!.init!.body))).toMatchObject({ welcomeEmailEnabled: true });
    });
  });

  it('warns before the pair that refuses every administrator without a factor', async () => {
    stub();
    renderPage();

    await userEvent.click(
      await screen.findByRole('checkbox', { name: /second factor for the console/i }),
    );
    await userEvent.click(
      screen.getByRole('checkbox', { name: /enrol their own second factor/i }),
    );

    expect(
      await screen.findByText(/self-enrolment is off/i),
    ).toBeInTheDocument();
  });

  it('shows the server refusal rather than paraphrasing it', async () => {
    stub((url, init) =>
      init?.method === 'PUT'
        ? json(
            {
              type: 'https://syntra.dev/problems/would-lock-you-out',
              title: 'Set up your own second factor first',
              status: 409,
              detail: 'Self-enrolment is off, so this would lock you out. Set one up on the Security page, then save.',
            },
            409,
          )
        : json(settings),
    );
    renderPage();

    await userEvent.click(
      await screen.findByRole('checkbox', { name: /second factor for the console/i }),
    );
    await userEvent.click(screen.getByRole('button', { name: /save settings/i }));

    expect(await screen.findByText(/set one up on the security page/i)).toBeInTheDocument();
  });

  it('says a security key cannot be registered when the tenant has no domain', async () => {
    stub(() => json({ ...settings, primaryDomain: null, webauthnAvailable: false }));
    renderPage();

    expect(
      await screen.findByText(/only authenticator apps work/i),
    ).toBeInTheDocument();
  });
});

describe('the primary domain, and the passkeys it would break', () => {
  it('refuses to move the domain until the passkey count is acknowledged', async () => {
    // WebAuthn binds every credential to the relying party it was created
    // against. Moving the domain does not migrate them — it makes each one
    // unusable, silently, at whatever moment its holder next signs in. So the
    // save is refused with the number, and the number has to come back.
    let attempt = 0;
    stub((url, init) => {
      if (init?.method !== 'PUT') return json(settings);
      attempt += 1;
      const body = JSON.parse(String(init.body));
      if (body.ackPasskeys !== 3) {
        return json(
          {
            type: 'https://syntra.dev/problems/passkeys-would-break',
            title: 'Confirmation required',
            status: 409,
            detail: 'changing the primary domain will invalidate 3 registered security keys',
            passkeys: 3,
          },
          409,
        );
      }
      return json({ ...settings, primaryDomain: 'moved.example.com' });
    });
    renderPage();

    await setDomain('moved.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    // The count is shown, in the warning, with what it costs.
    expect(
      await screen.findByText(/security keys will stop working/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/3 keys are/)).toBeInTheDocument();

    // And the confirming control names the price rather than saying "OK".
    await userEvent.click(
      screen.getByRole('button', { name: /Change the domain and invalidate 3 keys/ }),
    );

    // Confirmed by a toast now, not a line at the foot of the form.
    expect(await screen.findByText('Settings saved')).toBeInTheDocument();
    expect(attempt).toBe(2);
    const sent = JSON.parse(String(calls.filter((c) => c.init?.method === 'PUT').at(-1)!.init!.body));
    expect(sent).toMatchObject({ primaryDomain: 'moved.example.com', ackPasskeys: 3 });
  });

  it('reopens the question when the domain is edited after the warning', async () => {
    // The count acknowledged was for the value typed at the time. Editing it
    // makes that answer stale, and carrying it forward would confirm a
    // decision about a different change.
    stub((url, init) => {
      if (init?.method !== 'PUT') return json(settings);
      return json(
        {
          type: 'https://syntra.dev/problems/passkeys-would-break',
          title: 'Confirmation required',
          status: 409,
          detail: 'would invalidate 3 keys',
          passkeys: 3,
        },
        409,
      );
    });
    renderPage();

    const field = await setDomain('first.example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText(/3 keys are/)).toBeInTheDocument();

    await userEvent.type(field, 'x');
    expect(screen.queryByText(/3 keys are/)).toBeNull();
  });

  it('sends null for an empty domain rather than an empty string', async () => {
    // Empty means "clear it", which turns WebAuthn off. An empty string is a
    // hostname the resolver would compare against and never match.
    stub((url, init) => (init?.method === 'PUT' ? json(settings) : json(settings)));
    renderPage();

    await setDomain('');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true));
    const sent = JSON.parse(
      String(calls.find((c) => c.init?.method === 'PUT')!.init!.body),
    );
    expect(sent.primaryDomain).toBeNull();
  });
});

describe('SettingsSignInTab and session lifetimes', () => {
  const bodyOf = (init?: RequestInit) =>
    JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

  it('shows the lifetimes in force and saves them as numbers', async () => {
    stub();
    renderPage();

    const adminIdle = (await screen.findByLabelText(
      /console idle timeout/i,
    )) as HTMLInputElement;
    await waitFor(() => expect(adminIdle.value).toBe('15'));
    expect(screen.getByLabelText(/portal session lasts/i)).toHaveValue(720);

    fireEvent.change(adminIdle, { target: { value: '10' } });
    await userEvent.click(screen.getByRole('button', { name: /save settings/i }));

    await waitFor(() => {
      const put = calls.find((c) => c.init?.method === 'PUT');
      expect(put).toBeDefined();
      expect(bodyOf(put!.init)).toMatchObject({
        adminSessionIdleMinutes: 10,
        adminSessionAbsoluteMinutes: 120,
        portalSessionIdleMinutes: 60,
        portalSessionAbsoluteMinutes: 720,
      });
    });
  });

  it('warns that shortening reaches sessions already signed in, only while shortening', async () => {
    stub();
    renderPage();

    const field = (await screen.findByLabelText(
      /console session lasts/i,
    )) as HTMLInputElement;
    await waitFor(() => expect(field.value).toBe('120'));
    expect(screen.queryByText(/apply to current sessions/i)).toBeNull();

    fireEvent.change(field, { target: { value: '60' } });
    expect(await screen.findByText(/apply to current sessions/i)).toBeInTheDocument();

    fireEvent.change(field, { target: { value: '240' } });
    await waitFor(() =>
      expect(screen.queryByText(/apply to current sessions/i)).toBeNull(),
    );
  });
});

describe('SettingsSignInTab and the security-key requirement', () => {
  const bodyOf = (init?: RequestInit) =>
    JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

  it('warns about the sessions it ends before it is switched on, and sends it', async () => {
    stub();
    renderPage();

    const box = await screen.findByRole('checkbox', {
      name: /security key for the console/i,
    });
    expect(box).not.toBeChecked();
    expect(screen.queryByText(/sessions without a key will end/i)).toBeNull();

    await userEvent.click(box);
    expect(
      await screen.findByText(/sessions without a key will end/i),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /save settings/i }));
    await waitFor(() => {
      const put = calls.find((c) => c.init?.method === 'PUT');
      expect(bodyOf(put!.init).adminWebauthnRequired).toBe(true);
    });
  });

  it('shows the lockout refusal in the server\'s words', async () => {
    stub((url, init) =>
      init?.method === 'PUT'
        ? json(
            {
              type: 'https://syntra.dev/problems/security-key-session-required',
              title: 'Elevate with your security key first',
              status: 409,
              detail: 'Your session did not use a security key. Elevate with your key, then save.',
            },
            409,
          )
        : json(settings),
    );
    renderPage();

    await userEvent.click(
      await screen.findByRole('checkbox', { name: /security key for the console/i }),
    );
    await userEvent.click(screen.getByRole('button', { name: /save settings/i }));

    expect(
      await screen.findByText(/elevate with your key/i),
    ).toBeInTheDocument();
  });

  it('cannot be switched on without a domain, but can always be switched off', async () => {
    stub(() => json({ ...settings, primaryDomain: null, webauthnAvailable: false }));
    const { unmount } = renderPage();
    expect(
      await screen.findByRole('checkbox', { name: /security key for the console/i }),
    ).toBeDisabled();
    unmount();

    stub(() =>
      json({
        ...settings,
        primaryDomain: null,
        webauthnAvailable: false,
        adminWebauthnRequired: true,
      }),
    );
    renderPage();
    const box = await screen.findByRole('checkbox', {
      name: /security key for the console/i,
    });
    await waitFor(() => expect(box).toBeChecked());
    expect(box).toBeEnabled();
  });
});

describe('SettingsSignInTab and account lockout', () => {
  const bodyOf = (init?: RequestInit) =>
    JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

  it('hides the numbers until lockout is switched on', async () => {
    stub();
    renderPage();

    expect(await screen.findByLabelText(/lock an account after/i)).not.toBeChecked();
    expect(screen.queryByLabelText(/failures before locking/i)).toBeNull();
  });

  it('saves zero for a tenant that leaves it off', async () => {
    const user = userEvent.setup();
    stub();
    renderPage();

    await user.click(await screen.findByRole('button', { name: /save settings/i }));

    const put = calls.find((c) => c.init?.method === 'PUT')!;
    expect(bodyOf(put.init).lockoutThreshold).toBe(0);
  });

  it('saves the default threshold when it is switched on', async () => {
    const user = userEvent.setup();
    stub();
    renderPage();

    await user.click(await screen.findByLabelText(/lock an account after/i));
    await user.click(screen.getByRole('button', { name: /save settings/i }));

    const put = calls.find((c) => c.init?.method === 'PUT')!;
    // Five, not the contract's floor of three: the floor and the default are
    // different questions, and starting somebody at three costs them two more
    // attempts on their first typo.
    expect(bodyOf(put.init).lockoutThreshold).toBe(5);
  });

  it('warns when the lock will never lift itself', async () => {
    const user = userEvent.setup();
    stub(() => json({ ...settings, lockoutThreshold: 5, lockoutDurationMinutes: 0 }));
    renderPage();

    expect(
      await screen.findByText(/locks never expire/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/must unlock each account/i)).toBeInTheDocument();
    await user.clear(screen.getByLabelText(/lock lasts/i));
    await user.type(screen.getByLabelText(/lock lasts/i), '30');
    await waitFor(() =>
      expect(screen.queryByText(/locks never expire/i)).toBeNull(),
    );
  });
});
