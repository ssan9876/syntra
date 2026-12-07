import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificationsPanel } from './NotificationsPanel.js';

const json = (body: unknown, status = 200, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });

const STEP_UP = '/login?step_up=1&next=%2Fsecurity';
const unlinked = { mode: 'immediate', chat: false, chatAvailable: true, slack: null };
const linked = { ...unlinked, slack: { teamId: 'T0ACME', slackUserId: 'UJAN', linkedAt: '2026-12-09T10:00:00Z' } };

beforeEach(() => vi.restoreAllMocks());

describe('NotificationsPanel', () => {
  it('shows no Slack controls while the organization has Slack off', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ ...unlinked, chatAvailable: false }));
    render(<NotificationsPanel stepUpHref={STEP_UP} />);
    expect(await screen.findByLabelText('Email')).toHaveValue('immediate');
    expect(screen.queryByRole('button', { name: 'Connect Slack' })).toBeNull();
    expect(screen.queryByLabelText('Also send to Slack')).toBeNull();
  });

  it('shows the command to type in Slack, and keeps the Slack copy off until connected', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(unlinked))
      .mockResolvedValueOnce(json({ code: 'ABCD-EFGH', command: '/syntra link ABCD-EFGH', expiresAt: '2026-12-09T10:10:00Z' }, 201));
    render(<NotificationsPanel stepUpHref={STEP_UP} />);
    expect(await screen.findByLabelText('Also send to Slack')).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Connect Slack' }));
    expect(await screen.findByText('/syntra link ABCD-EFGH')).toBeVisible();
    expect(String(fetch.mock.calls[1]![0])).toBe('/api/portal/chat/slack/link-code');
  });

  it('asks for a second factor when the code needs one', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(unlinked))
      .mockResolvedValueOnce(
        json(
          { type: 'https://syntra.dev/problems/step-up-required', title: 'Step-up required', status: 403 },
          403,
          'application/problem+json',
        ),
      );
    render(<NotificationsPanel stepUpHref={STEP_UP} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Connect Slack' }));
    expect(await screen.findByText('Sign in again with a second factor to connect Slack.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', STEP_UP);
  });

  it('turns the Slack copy on once connected', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(linked))
      .mockResolvedValueOnce(json({ ...linked, chat: true }));
    render(<NotificationsPanel stepUpHref={STEP_UP} />);
    expect(await screen.findByText('Connected')).toBeVisible();
    await userEvent.click(screen.getByLabelText('Also send to Slack'));
    await waitFor(() => expect(screen.getByLabelText('Also send to Slack')).toBeChecked());
    expect(fetch.mock.calls[1]![1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ chat: true }) });
  });
});
