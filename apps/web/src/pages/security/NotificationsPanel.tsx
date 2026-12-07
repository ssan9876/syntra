import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Check, Identifier, Panel, Select, SkeletonRows, StateBadge } from '@syntra/ui';
import type { ChatLinkCodeResponse, NotificationPreferencesResponse } from '@syntra/contracts';
import { ApiError, api, problemMessage } from '../../session/api.js';
import { useLocale, useT } from '../../i18n/LocaleProvider.js';

type Mode = NotificationPreferencesResponse['mode'];

/**
 * How a person is told about approvals and their own requests: each email as
 * it happens or a daily summary, and a copy in Slack once they connect it.
 *
 * Connecting goes one way only: Syntra shows a code to the signed-in person,
 * who types it into Slack. Slack never names the Syntra account.
 */
export function NotificationsPanel({ stepUpHref }: { stepUpHref: string }) {
  const t = useT();
  const { format } = useLocale();
  const [prefs, setPrefs] = useState<NotificationPreferencesResponse | null>(null);
  const [code, setCode] = useState<ChatLinkCodeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setPrefs(await api<NotificationPreferencesResponse>('/api/portal/notification-preferences'));
    } catch {
      setError(t('notifications.load_failed'));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(change: { mode?: Mode; chat?: boolean }) {
    setBusy(true);
    setError(null);
    try {
      setPrefs(
        await api<NotificationPreferencesResponse>('/api/portal/notification-preferences', {
          method: 'PUT',
          body: JSON.stringify(change),
        }),
      );
    } catch (cause) {
      setError(problemMessage(cause, t('notifications.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  async function connect() {
    setBusy(true);
    setError(null);
    setStepUp(false);
    try {
      setCode(await api<ChatLinkCodeResponse>('/api/portal/chat/slack/link-code', { method: 'POST' }));
    } catch (cause) {
      if (cause instanceof ApiError && cause.kind === 'step-up-required') setStepUp(true);
      else setError(problemMessage(cause, t('notifications.code_failed')));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setError(null);
    try {
      await api('/api/portal/chat/slack/link', { method: 'DELETE' });
      setCode(null);
      await load();
    } catch (cause) {
      setError(problemMessage(cause, t('notifications.not_disconnected')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('notifications.title')} bodyClassName="p-4 space-y-4">
      {error && <Alert tone="danger">{error}</Alert>}
      {stepUp && (
        <Alert tone="warning">
          <span>{t('notifications.step_up')}</span>
          <a href={stepUpHref} className="ml-2 font-medium underline">
            {t('app_passwords.sign_in_again')}
          </a>
        </Alert>
      )}
      {!prefs && !error && <SkeletonRows rows={2} cols={2} />}
      {prefs && (
        <>
          <Select
            label={t('notifications.email')}
            value={prefs.mode}
            disabled={busy}
            onChange={(mode) => void save({ mode: mode as Mode })}
            options={[
              { value: 'immediate', label: t('notifications.email_immediate') },
              { value: 'daily', label: t('notifications.email_daily') },
            ]}
          />
          {prefs.chatAvailable && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-medium text-ink">{t('notifications.slack')}</span>
                {prefs.slack ? (
                  <>
                    <StateBadge state="healthy">{t('notifications.slack_connected')}</StateBadge>
                    <Button size="sm" variant="ghost" loading={busy} onClick={() => void disconnect()}>
                      {t('notifications.slack_disconnect')}
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="primary" loading={busy} onClick={() => void connect()}>
                    {t('notifications.slack_connect')}
                  </Button>
                )}
              </div>
              {code && !prefs.slack && (
                <div className="space-y-2 text-sm">
                  <p>{t('notifications.slack_type', { date: format.dateTime(code.expiresAt) })}</p>
                  <Identifier value={code.command} />
                  <Button size="sm" variant="ghost" onClick={() => void load()}>
                    {t('notifications.slack_done')}
                  </Button>
                </div>
              )}
              <Check
                checked={prefs.chat}
                disabled={busy || !prefs.slack}
                onChange={(chat) => void save({ chat })}
                label={t('notifications.chat')}
              />
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
