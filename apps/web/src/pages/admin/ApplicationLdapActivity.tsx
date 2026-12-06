import { Link } from 'react-router-dom';
import { Alert, Empty, Panel, SkeletonRows, StateBadge, Table } from '@syntra/ui';
import type { LdapBindActivityResponse, LdapRecentBind } from '@syntra/contracts';
import { useCan } from '../../session/SessionProvider.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useConsoleT, type ConsoleKey } from '../../i18n/console/index.js';

/** The reasons `ldap.bind` records. Any other is shown as the audit event has it. */
const REASONS: Record<string, ConsoleKey> = {
  invalid_credentials: 'ldap.bind_reason_invalid_credentials',
  app_password_expired: 'ldap.bind_reason_app_password_expired',
  user_inactive: 'ldap.bind_reason_user_inactive',
  account_locked: 'ldap.bind_reason_account_locked',
  factor_locked: 'ldap.bind_reason_factor_locked',
  not_assigned: 'ldap.bind_reason_not_assigned',
};

/** Where the audit log opens on this application's binds. */
export const ldapBindsAuditLink = (applicationId: string) =>
  `/admin/activity?tab=all&action=ldap.bind&target=${applicationId}`;

/**
 * An LDAP application's recent binds and the logins and addresses the bind
 * throttle is refusing now. Read-only, and read from the audit log: it
 * renders nothing without `audit.read`.
 */
export function ApplicationLdapActivity({ applicationId }: { applicationId: string }) {
  const t = useConsoleT();
  const { format } = useLocale();
  const can = useCan();
  const mayRead = can('audit.read');
  const { data, error } = useApiResource<LdapBindActivityResponse>(
    mayRead ? `/api/admin/applications/${applicationId}/ldap/activity` : null,
  );
  if (!mayRead) return null;

  const result = (bind: LdapRecentBind) => {
    if (bind.outcome === 'success') {
      const key: ConsoleKey =
        bind.credential === 'app_password'
          ? 'ldap.bind_ok_app_password'
          : bind.credential === 'primary_password'
            ? 'ldap.bind_ok_primary_password'
            : 'ldap.bind_ok';
      return <StateBadge state="healthy">{t(key)}</StateBadge>;
    }
    const known = bind.reason === null ? undefined : REASONS[bind.reason];
    return (
      <StateBadge state="blocked">
        {known ? t(known) : t('ldap.bind_refused', { reason: bind.reason ?? '—' })}
      </StateBadge>
    );
  };

  const now = Date.now();
  const blocked = (data?.blocked ?? []).filter((block) => new Date(block.blockedUntil).getTime() > now);

  return (
    <>
      <Panel
        title={t('ldap.binds_title')}
        actions={
          <Link
            to={ldapBindsAuditLink(applicationId)}
            className="text-sm font-medium text-accent underline underline-offset-2 hover:text-primary"
          >
            {t('ldap.binds_all')}
          </Link>
        }
      >
        {error && (
          <div className="p-4">
            <Alert tone="danger">{t('ldap.binds_load_failed')}</Alert>
          </div>
        )}
        {!data && !error && <SkeletonRows rows={3} />}
        {data && data.recentBinds.length === 0 && <Empty title={t('ldap.binds_empty')} />}
        {data && data.recentBinds.length > 0 && (
          <Table tight label={t('ldap.binds_title')}>
            <thead>
              <tr>
                <th scope="col">{t('ldap.binds_col_time')}</th>
                <th scope="col">{t('ldap.binds_col_login')}</th>
                <th scope="col">{t('ldap.binds_col_address')}</th>
                <th scope="col">{t('ldap.binds_col_result')}</th>
              </tr>
            </thead>
            <tbody>
              {data.recentBinds.map((bind) => (
                <tr key={bind.id}>
                  <td className="whitespace-nowrap">{format.dateTime(bind.occurredAt)}</td>
                  <td>{bind.login ?? '—'}</td>
                  <td>{bind.sourceIp ?? '—'}</td>
                  <td>{result(bind)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>

      <Panel title={t('ldap.blocked_title')}>
        {error && (
          <div className="p-4">
            <Alert tone="danger">{t('ldap.blocked_load_failed')}</Alert>
          </div>
        )}
        {!data && !error && <SkeletonRows rows={1} />}
        {data && blocked.length === 0 && <Empty title={t('ldap.blocked_empty')} />}
        {data && blocked.length > 0 && (
          <Table tight label={t('ldap.blocked_title')}>
            <thead>
              <tr>
                <th scope="col">{t('ldap.blocked_col_subject')}</th>
                <th scope="col">{t('ldap.blocked_col_until')}</th>
              </tr>
            </thead>
            <tbody>
              {blocked.map((block) => (
                <tr key={`${block.scope}|${block.login ?? block.address ?? ''}`}>
                  <td>
                    {block.scope === 'login'
                      ? t('ldap.blocked_login', { login: block.login ?? '—' })
                      : t('ldap.blocked_address', { address: block.address ?? '—' })}
                  </td>
                  <td className="whitespace-nowrap">{format.dateTime(block.blockedUntil)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </>
  );
}
