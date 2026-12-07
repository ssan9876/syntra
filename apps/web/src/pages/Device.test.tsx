import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SessionProvider } from '../session/SessionProvider.js';
import { takeChallenge } from '../mfa/challenge-store.js';
import { Device } from './Device.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status < 400 ? 'application/json' : 'application/problem+json',
    },
  });

const problem = (type: string, status: number) =>
  json({ type: `https://syntra.dev/problems/${type}`, title: 'Refused', status }, status);

const CONFIRM = {
  status: 'confirm',
  userCode: 'BCDF-GHJK',
  application: { id: 'app-1', name: 'Deploy CLI' },
  expiresAt: '2030-01-01T00:00:00.000Z',
};

/** Answers each portal device route with what `answers` names for it. */
function mockApi(answers: Partial<Record<'lookup' | 'approve' | 'deny', () => Response>>) {
  const sent: { url: string; body: unknown }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    const action = /\/api\/portal\/device\/(lookup|approve|deny)$/.exec(url)?.[1] as
      | 'lookup'
      | 'approve'
      | 'deny'
      | undefined;
    if (action) {
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      const answer = answers[action];
      return Promise.resolve(answer ? answer() : json({}, 500));
    }
    // The session probe, and anything else the shell asks for.
    return Promise.resolve(json({ status: 'unauthenticated' }, 401));
  });
  return sent;
}

const renderPage = (entry = '/device') =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <SessionProvider>
        <Routes>
          <Route path="/device" element={<Device />} />
          <Route path="/mfa" element={<h1>Step up</h1>} />
          <Route path="/enrol" element={<h1>Enrol</h1>} />
        </Routes>
      </SessionProvider>
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe('the device sign-in page', () => {
  it('looks a typed code up, names the application, and approves it', async () => {
    const sent = mockApi({
      lookup: () => json(CONFIRM),
      approve: () => json({ status: 'approved', application: CONFIRM.application }),
    });
    renderPage();

    await userEvent.type(screen.getByLabelText('Code shown on the device'), 'bcdf ghjk');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(
      await screen.findByRole('heading', { name: 'Sign in to Deploy CLI?' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('device-code')).toHaveTextContent('BCDF-GHJK');
    // Looking up approved nothing.
    expect(sent.map((s) => s.url)).toEqual(['/api/portal/device/lookup']);
    expect(sent[0]!.body).toEqual({ userCode: 'bcdf ghjk' });

    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Device signed in')).toBeInTheDocument();
    expect(sent[1]).toEqual({
      url: '/api/portal/device/approve',
      body: { userCode: 'BCDF-GHJK' },
    });
  });

  it('takes a code from the address, and still asks before approving', async () => {
    const sent = mockApi({ lookup: () => json(CONFIRM) });
    renderPage('/device?user_code=BCDF-GHJK');

    expect(
      await screen.findByRole('heading', { name: 'Sign in to Deploy CLI?' }),
    ).toBeInTheDocument();
    expect(sent.map((s) => s.url)).toEqual(['/api/portal/device/lookup']);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('denies', async () => {
    const sent = mockApi({
      lookup: () => json(CONFIRM),
      deny: () => json({ status: 'denied', application: CONFIRM.application }),
    });
    renderPage('/device?user_code=BCDF-GHJK');

    await userEvent.click(await screen.findByRole('button', { name: 'Deny' }));
    expect(await screen.findByText('Sign-in denied')).toBeInTheDocument();
    expect(screen.getByText('The device was not signed in to Deploy CLI.')).toBeInTheDocument();
    expect(sent.map((s) => s.url)).toContain('/api/portal/device/deny');
  });

  it('says so when the person has no access to the application', async () => {
    mockApi({ lookup: () => problem('not-assigned', 403) });
    renderPage('/device?user_code=BCDF-GHJK');

    expect(
      await screen.findByText('You do not have access to the application this code is for.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('names the code it could not find', async () => {
    mockApi({ lookup: () => problem('device-code-not-found', 404) });
    renderPage();

    await userEvent.type(screen.getByLabelText('Code shown on the device'), 'WXYZ-WXYZ');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(
      await screen.findByText(
        'No sign-in is waiting for code WXYZ-WXYZ. Check the code or start again on the device.',
      ),
    ).toBeInTheDocument();
  });

  it('sends the person to a second factor first, and back here with the code', async () => {
    mockApi({
      lookup: () =>
        json({
          status: 'challenge',
          attemptToken: 'attempt-1',
          expiresAt: '2030-01-01T00:00:00.000Z',
          acceptableFactors: ['totp'],
        }),
    });
    renderPage('/device?user_code=BCDF-GHJK');

    expect(await screen.findByRole('heading', { name: 'Step up' })).toBeInTheDocument();
    await waitFor(() => {
      const stored = takeChallenge();
      expect(stored).toMatchObject({
        kind: 'verify',
        attemptToken: 'attempt-1',
        factors: ['totp'],
        returnTo: '/device?user_code=BCDF-GHJK',
      });
    });
  });
});
