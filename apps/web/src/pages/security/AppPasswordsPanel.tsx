import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Alert, Button, Empty, Field, Identifier, Panel, Select, SkeletonRows, StateBadge, useToast } from '@syntra/ui';
import type { AppPasswordCreated, AppPasswordView } from '@syntra/contracts';
import { ApiError, api, problemMessage } from '../../session/api.js';
import { useLocale, useT } from '../../i18n/LocaleProvider.js';

interface Listing {
  appPasswords: AppPasswordView[];
  /** The LDAP and RADIUS applications a new one may be made for. */
  applications: { id: string; name: string }[];
}

const EXPIRY_DAYS = ['never', '30', '90', '365'] as const;

/**
 * App passwords for LDAP and RADIUS applications: create one, see it once, list and
 * revoke.
 *
 * One component for both places they are made. In the portal a person makes
 * their own (`/api/portal/app-passwords`); in the console an administrator
 * makes one for a service account (`/api/admin/users/:id/app-passwords`).
 * `load` supplies the list and the applications to choose from, since the two
 * endpoints answer differently.
 */
export function AppPasswordsPanel({
  base,
  load: loadListing,
  mayManage = true,
  mayCreate = mayManage,
  stepUpHref,
  stepUpAlert,
}: {
  /** The collection URL, without a trailing slash. */
  base: string;
  load: () => Promise<Listing>;
  /** Revoke. */
  mayManage?: boolean;
  /** The create form. Defaults to `mayManage`. */
  mayCreate?: boolean;
  /**
   * Renders the refusal when creating one answers `step-up-required`, with
   * its way through: the console passes its **Confirm it is you** alert.
   */
  stepUpAlert?: (detail: string) => ReactNode;
  /**
   * Where to get a fresh second factor when creating one answers
   * `step-up-required`. Absent, the server's own sentence is shown.
   */
  stepUpHref?: string;
}) {
  const t = useT();
  const { format } = useLocale();
  const toast = useToast();
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applicationId, setApplicationId] = useState('');
  const [name, setName] = useState('');
  const [expiresIn, setExpiresIn] = useState<(typeof EXPIRY_DAYS)[number]>('never');
  const [created, setCreated] = useState<AppPasswordCreated | null>(null);
  const [busy, setBusy] = useState(false);
  const [stepUp, setStepUp] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const body = await loadListing();
      setListing({ appPasswords: body.appPasswords ?? [], applications: body.applications ?? [] });
      setApplicationId((current) => current || body.applications?.[0]?.id || '');
    } catch {
      setError(t('app_passwords.load_failed'));
    }
  }, [loadListing, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    if (busy || name.trim() === '' || applicationId === '') return;
    setBusy(true);
    setError(null);
    setStepUp(null);
    try {
      const expiresAt = expiresIn === 'never' ? null : new Date(Date.now() + Number(expiresIn) * 86_400_000).toISOString();
      const result = await api<AppPasswordCreated>(base, {
        method: 'POST',
        body: JSON.stringify({ applicationId, name: name.trim(), expiresAt }),
      });
      setCreated(result);
      setName('');
      await load();
    } catch (cause) {
      if (cause instanceof ApiError && cause.kind === 'step-up-required') {
        setStepUp(stepUpHref ? t('app_passwords.step_up') : problemMessage(cause, t('app_passwords.step_up')));
      } else {
        setError(problemMessage(cause, t('app_passwords.not_created')));
      }
    } finally {
      setBusy(false);
    }
  }

  async function revoke(row: AppPasswordView) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api(`${base}/${row.id}`, { method: 'DELETE' });
      toast({ title: t('app_passwords.revoked_toast', { name: row.name }) });
      await load();
    } catch {
      setError(t('app_passwords.not_revoked', { name: row.name }));
    } finally {
      setBusy(false);
    }
  }

  const expired = (row: AppPasswordView) => row.expiresAt !== null && new Date(row.expiresAt) <= new Date();
  const state = (row: AppPasswordView) =>
    row.revokedAt ? t('app_passwords.revoked') : expired(row) ? t('app_passwords.expired') : null;
  const expiry = (row: AppPasswordView) =>
    row.expiresAt === null
      ? t('app_passwords.no_expiry')
      : t(expired(row) ? 'app_passwords.expired_on' : 'app_passwords.expires_on', { date: format.date(row.expiresAt) });

  return (
    <Panel title={t('app_passwords.title')} bodyClassName="p-4 space-y-4">
      {error && <Alert tone="danger">{error}</Alert>}
      {stepUp && stepUpAlert && stepUpAlert(stepUp)}
      {stepUp && !stepUpAlert && (
        <Alert tone="warning">
          <span>{stepUp}</span>
          {stepUpHref && (
            <a href={stepUpHref} className="ml-2 font-medium underline">
              {t('app_passwords.sign_in_again')}
            </a>
          )}
        </Alert>
      )}

      {created && (
        <div className="space-y-3">
          <Alert tone="warning" title={t('app_passwords.created_title', { app: created.applicationName })}>
            {t('app_passwords.shown_once')}
          </Alert>
          <dl className="space-y-2 text-sm">
            <dt className="font-medium text-ink">{t(created.bindDn ? 'app_passwords.bind_dn' : 'app_passwords.user_name')}</dt>
            <dd>
              <Identifier value={created.bindDn ?? created.userName} />
            </dd>
            <dt className="font-medium text-ink">{t('app_passwords.password')}</dt>
            <dd>
              <Identifier value={created.password} />
            </dd>
          </dl>
          <Button size="sm" variant="secondary" onClick={() => setCreated(null)}>
            {t('app_passwords.done')}
          </Button>
        </div>
      )}

      {listing === null && !error && <SkeletonRows rows={2} />}

      {listing !== null && listing.appPasswords.length === 0 && <Empty title={t('app_passwords.empty')} />}

      {listing !== null && listing.appPasswords.length > 0 && (
        <ul className="divide-y divide-border-subtle">
          {listing.appPasswords.map((row) => (
            <li key={row.id} className="flex items-center gap-4 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1">
                <div className="text-sm text-ink">
                  {row.name} · {row.applicationName}
                  {state(row) && (
                    <span className="ml-2">
                      <StateBadge state="inactive">{state(row)}</StateBadge>
                    </span>
                  )}
                </div>
                <div className="text-xs text-muted">
                  {t('app_passwords.created_on', { date: format.date(row.createdAt) })}
                  {' · '}
                  {row.lastUsedAt
                    ? t('app_passwords.last_used', { date: format.dateTime(row.lastUsedAt) })
                    : t('app_passwords.never_used')}
                  {' · '}
                  {expiry(row)}
                </div>
              </div>
              {mayManage && !row.revokedAt && (
                <Button variant="danger-quiet" size="sm" disabled={busy} onClick={() => void revoke(row)}>
                  {t('app_passwords.revoke')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {mayCreate && listing !== null && listing.applications.length === 0 && (
        <p className="text-sm text-muted">{t('app_passwords.no_apps')}</p>
      )}

      {mayCreate && listing !== null && listing.applications.length > 0 && (
        <form
          noValidate
          className="grid gap-3 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Select
            name="applicationId"
            label={t('app_passwords.application')}
            value={applicationId}
            onChange={setApplicationId}
            options={listing.applications.map((a) => ({ value: a.id, label: a.name }))}
          />
          <Field name="name" label={t('app_passwords.name')} value={name} onChange={setName} maxLength={100} />
          <Select
            name="expiry"
            label={t('app_passwords.expires')}
            value={expiresIn}
            onChange={(v) => setExpiresIn(v as (typeof EXPIRY_DAYS)[number])}
            options={EXPIRY_DAYS.map((d) => ({
              value: d,
              label:
                d === 'never'
                  ? t('app_passwords.expires_never')
                  : d === '365'
                    ? t('app_passwords.expires_year')
                    : t('app_passwords.expires_days', { count: Number(d) }),
            }))}
          />
          <Button type="submit" variant="primary" loading={busy} disabled={name.trim() === ''}>
            {t('app_passwords.create')}
          </Button>
        </form>
      )}
    </Panel>
  );
}
