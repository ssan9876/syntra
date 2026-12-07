import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatTab } from './ChatTab.js';

const json = (body: unknown, status = 200, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });

const settings = {
  slack: {
    enabled: true,
    teamId: 'T0ACME',
    alertsChannel: 'C0ALERTS',
    botTokenSet: true,
    signingSecretSet: true,
    linkedAccounts: 3,
    interactivityUrl: 'https://acme.syntra.test/api/chat/slack/interactions',
    slashCommandUrl: 'https://acme.syntra.test/api/chat/slack/commands',
  },
  teams: { enabled: false, workflowUrlSet: false },
  deliveries: { pending: 0, failing: 0, lastError: null, lastErrorAt: null },
};

beforeEach(() => vi.restoreAllMocks());

describe('ChatTab', () => {
  it('shows the Slack settings and the URLs to paste, never a credential', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(settings));
    render(<ChatTab />);
    expect(await screen.findByText(settings.slack.interactivityUrl)).toBeVisible();
    expect(screen.getByText(settings.slack.slashCommandUrl)).toBeVisible();
    expect(screen.getByLabelText('Workspace ID')).toHaveValue('T0ACME');
    expect(screen.getByLabelText('Bot token')).toHaveValue('');
    expect(screen.getByLabelText('Bot token')).toHaveAttribute('placeholder', 'Set. Leave empty to keep it.');
    expect(screen.getByText('3')).toBeVisible();
  });

  it('sends only the credentials that were typed', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(settings)).mockResolvedValueOnce(json(settings));
    render(<ChatTab />);
    await userEvent.type(await screen.findByLabelText('Signing secret'), 'abc123');
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]!);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(String(fetch.mock.calls[1]![0])).toBe('/api/admin/chat/slack');
    expect(JSON.parse(String(fetch.mock.calls[1]![1]!.body))).toEqual({
      enabled: true,
      teamId: 'T0ACME',
      alertsChannel: 'C0ALERTS',
      signingSecret: 'abc123',
    });
    expect(await screen.findByText('Saved.')).toBeVisible();
  });

  it("shows a field error against the field, and the test message's answer", async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(settings))
      .mockResolvedValueOnce(
        json(
          {
            type: 'https://syntra.dev/problems/invalid-chat-settings',
            title: 'Chat settings not saved',
            status: 422,
            errors: [{ path: 'workflowUrl', message: 'Add the workflow URL before turning Teams on.' }],
          },
          422,
          'application/problem+json',
        ),
      )
      .mockResolvedValueOnce(json({ ok: true, message: 'Test message sent to channel C0ALERTS.' }));
    render(<ChatTab />);
    await userEvent.click(await screen.findByLabelText('Send to Teams'));
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[1]!);
    expect(await screen.findByText('Add the workflow URL before turning Teams on.')).toBeVisible();

    await userEvent.click(screen.getAllByRole('button', { name: 'Send test message' })[0]!);
    expect(await screen.findByText('Test message sent to channel C0ALERTS.')).toBeVisible();
  });

  it('says how many chat messages gave up', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json({ ...settings, deliveries: { pending: 0, failing: 2, lastError: 'token_revoked', lastErrorAt: '2026-12-09T10:00:00Z' } }),
    );
    render(<ChatTab />);
    expect(await screen.findByText('2 chat messages not delivered')).toBeVisible();
    expect(screen.getByText(/token_revoked/)).toBeVisible();
  });
});
