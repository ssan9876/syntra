import { useEffect, useState } from 'react';
import { Alert, Button, Check, Field, Identifier, Panel, SkeletonRows } from '@syntra/ui';
import type { ChatSettingsResponse, ChatTestResponse } from '@syntra/contracts';
import { api, problemMessage } from '../../session/api.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { fieldErrors, useApiResource } from './hooks.js';

type Provider = 'slack' | 'teams';
type Result = { tone: 'success' | 'danger'; text: string };

/** Shapes, not words: the same in every language. */
const EXAMPLE = { teamId: 'T0123ABCD', channel: 'C0123ABCD', botToken: 'xoxb-…', url: 'https://' };

/**
 * Slack and Microsoft Teams: the connection, what to paste into the Slack
 * app, a test message, and whether chat messages are getting through.
 *
 * Credentials are write-only. A field left empty keeps what is stored; the
 * response says only whether one is set.
 */
export function ChatTab() {
  const t = useConsoleT();
  const { format } = useLocale();
  const resource = useApiResource<ChatSettingsResponse>('/api/admin/chat');
  const [settings, setSettings] = useState<ChatSettingsResponse | null>(null);

  useEffect(() => {
    if (resource.data) setSettings(resource.data);
  }, [resource.data]);

  if (resource.error) return <Alert tone="danger">{resource.error}</Alert>;
  if (!settings) return <SkeletonRows rows={4} cols={2} />;

  const { deliveries } = settings;
  return (
    <div className="space-y-4">
      {deliveries.failing > 0 && (
        <Alert tone="danger" title={t.plural('chat.failing', deliveries.failing)}>
          {deliveries.lastError
            ? t('chat.last_error', {
                error: deliveries.lastError,
                date: deliveries.lastErrorAt ? format.dateTime(deliveries.lastErrorAt) : '',
              })
            : null}
        </Alert>
      )}
      <SlackPanel settings={settings} onSaved={setSettings} />
      <TeamsPanel settings={settings} onSaved={setSettings} />
    </div>
  );
}

function TestButton({ provider, disabled }: { provider: Provider; disabled: boolean }) {
  const t = useConsoleT();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  async function send() {
    setBusy(true);
    setResult(null);
    try {
      const sent = await api<ChatTestResponse>('/api/admin/chat/test', {
        method: 'POST',
        body: JSON.stringify({ provider }),
      });
      setResult({ tone: sent.ok ? 'success' : 'danger', text: sent.message });
    } catch (cause) {
      setResult({ tone: 'danger', text: problemMessage(cause, t('chat.test_failed')) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button loading={busy} disabled={disabled} onClick={() => void send()}>
        {t('chat.test')}
      </Button>
      <div aria-live="polite">{result ? <Alert tone={result.tone}>{result.text}</Alert> : null}</div>
    </div>
  );
}

function SlackPanel({
  settings,
  onSaved,
}: {
  settings: ChatSettingsResponse;
  onSaved(next: ChatSettingsResponse): void;
}) {
  const t = useConsoleT();
  const { slack } = settings;
  const [enabled, setEnabled] = useState(slack.enabled);
  const [teamId, setTeamId] = useState(slack.teamId ?? '');
  const [alertsChannel, setAlertsChannel] = useState(slack.alertsChannel ?? '');
  const [botToken, setBotToken] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function save() {
    setBusy(true);
    setErrors({});
    setFailure(null);
    setSaved(false);
    try {
      const next = await api<ChatSettingsResponse>('/api/admin/chat/slack', {
        method: 'PUT',
        body: JSON.stringify({
          enabled,
          teamId: teamId.trim() || null,
          alertsChannel: alertsChannel.trim() || null,
          ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
          ...(signingSecret.trim() ? { signingSecret: signingSecret.trim() } : {}),
        }),
      });
      setBotToken('');
      setSigningSecret('');
      setSaved(true);
      onSaved(next);
    } catch (cause) {
      const byField = fieldErrors(cause);
      setErrors(byField);
      if (Object.keys(byField).length === 0) setFailure(problemMessage(cause, t('chat.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  const keep = t('chat.secret_kept');
  return (
    <Panel title={t('chat.slack_title')} bodyClassName="p-4 space-y-4">
      {failure && <Alert tone="danger">{failure}</Alert>}
      <Check checked={enabled} onChange={setEnabled} label={t('chat.slack_enabled')} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('chat.team_id')} value={teamId} onChange={setTeamId} error={errors.teamId} placeholder={EXAMPLE.teamId} />
        <Field
          label={t('chat.alerts_channel')}
          value={alertsChannel}
          onChange={setAlertsChannel}
          error={errors.alertsChannel}
          placeholder={EXAMPLE.channel}
        />
        <Field
          label={t('chat.bot_token')}
          type="password"
          autoComplete="off"
          value={botToken}
          onChange={setBotToken}
          error={errors.botToken}
          placeholder={slack.botTokenSet ? keep : EXAMPLE.botToken}
        />
        <Field
          label={t('chat.signing_secret')}
          type="password"
          autoComplete="off"
          value={signingSecret}
          onChange={setSigningSecret}
          error={errors.signingSecret}
          placeholder={slack.signingSecretSet ? keep : ''}
        />
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="font-medium text-ink">{t('chat.interactivity_url')}</dt>
        <dd>
          <Identifier value={slack.interactivityUrl} />
        </dd>
        <dt className="font-medium text-ink">{t('chat.slash_command_url')}</dt>
        <dd>
          <Identifier value={slack.slashCommandUrl} />
        </dd>
        <dt className="font-medium text-ink">{t('chat.linked_accounts')}</dt>
        <dd>{slack.linkedAccounts}</dd>
      </dl>
      <div className="flex flex-wrap items-start gap-3">
        <Button variant="primary" loading={busy} onClick={() => void save()}>
          {t('chat.save')}
        </Button>
        <TestButton provider="slack" disabled={!slack.enabled} />
      </div>
      <div aria-live="polite">{saved ? <Alert tone="success">{t('chat.saved')}</Alert> : null}</div>
    </Panel>
  );
}

function TeamsPanel({
  settings,
  onSaved,
}: {
  settings: ChatSettingsResponse;
  onSaved(next: ChatSettingsResponse): void;
}) {
  const t = useConsoleT();
  const { teams } = settings;
  const [enabled, setEnabled] = useState(teams.enabled);
  const [workflowUrl, setWorkflowUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function put(body: { enabled?: boolean; workflowUrl?: string | null }) {
    setBusy(true);
    setErrors({});
    setFailure(null);
    setSaved(false);
    try {
      const next = await api<ChatSettingsResponse>('/api/admin/chat/teams', { method: 'PUT', body: JSON.stringify(body) });
      setWorkflowUrl('');
      setSaved(true);
      setEnabled(next.teams.enabled);
      onSaved(next);
    } catch (cause) {
      const byField = fieldErrors(cause);
      setErrors(byField);
      if (Object.keys(byField).length === 0) setFailure(problemMessage(cause, t('chat.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('chat.teams_title')} bodyClassName="p-4 space-y-4">
      {failure && <Alert tone="danger">{failure}</Alert>}
      <Check checked={enabled} onChange={setEnabled} label={t('chat.teams_enabled')} />
      <Field
        label={t('chat.workflow_url')}
        type="password"
        autoComplete="off"
        value={workflowUrl}
        onChange={setWorkflowUrl}
        error={errors.workflowUrl}
        placeholder={teams.workflowUrlSet ? t('chat.secret_kept') : EXAMPLE.url}
      />
      <div className="flex flex-wrap items-start gap-3">
        <Button
          variant="primary"
          loading={busy}
          onClick={() => void put({ enabled, ...(workflowUrl.trim() ? { workflowUrl: workflowUrl.trim() } : {}) })}
        >
          {t('chat.save')}
        </Button>
        {teams.workflowUrlSet && (
          <Button variant="ghost" disabled={busy} onClick={() => void put({ enabled: false, workflowUrl: null })}>
            {t('chat.remove_url')}
          </Button>
        )}
        <TestButton provider="teams" disabled={!teams.enabled} />
      </div>
      <div aria-live="polite">{saved ? <Alert tone="success">{t('chat.saved')}</Alert> : null}</div>
    </Panel>
  );
}
