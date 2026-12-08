import { Link } from 'react-router-dom';
import { Alert, Empty, Panel, SkeletonRows, StateBadge, Status, Table, buttonClasses } from '@syntra/ui';
import { PageHeader } from './PageHeader.js';
import { useApiResource } from './hooks.js';
import { SignInRoutingRules } from './SignInRoutingRules.js';
import { useCan } from '../../session/SessionProvider.js';
import { useConsoleT } from '../../i18n/console/index.js';

/** One row of `GET /api/admin/upstreams`. */
export interface UpstreamRow {
  id: string;
  slug: string;
  name: string;
  protocol: 'oidc' | 'saml';
  enabled: boolean;
  createUsers: boolean;
}

/** The upstream SAML and OIDC providers people of this tenant sign in through. */
export function UpstreamsPage() {
  const t = useConsoleT();
  const can = useCan();
  const { data, error } = useApiResource<{ upstreams: UpstreamRow[] }>('/api/admin/upstreams');
  const add = can('access.manage') ? (
    <Link to="/admin/identity-providers/new" className={buttonClasses('primary')}>
      {t('upstreams.new')}
    </Link>
  ) : undefined;
  const actions = (
    <>
      <Link to="/admin/windows-sign-in" className={buttonClasses('secondary')}>
        {t('console.nav.windows_sign_in')}
      </Link>
      {add}
    </>
  );

  return (
    <>
      <PageHeader title={t('upstreams.title')} actions={actions} />
      {error && <Alert tone="danger">{error}</Alert>}
      {!error && (
        <Panel>
          {!data && <SkeletonRows rows={3} cols={4} />}
          {data?.upstreams.length === 0 && (
            <div className="p-6">
              <Empty title={t('upstreams.empty')} action={add} />
            </div>
          )}
          {data && data.upstreams.length > 0 && (
            <Table stackOnPhone label={t('upstreams.title')}>
              <thead>
                <tr>
                  <th scope="col">{t('upstreams.col_name')}</th>
                  <th scope="col">{t('upstreams.col_protocol')}</th>
                  <th scope="col">{t('upstreams.col_status')}</th>
                  <th scope="col">{t('upstreams.col_new_accounts')}</th>
                </tr>
              </thead>
              <tbody>
                {data.upstreams.map((upstream) => (
                  <tr key={upstream.id}>
                    <td>
                      <Link
                        to={`/admin/identity-providers/${upstream.id}`}
                        className="font-medium text-ink underline-offset-2 hover:text-primary hover:underline"
                      >
                        {upstream.name}
                      </Link>
                    </td>
                    <td>
                      {upstream.protocol === 'oidc'
                        ? t('upstreams.protocol_oidc')
                        : t('upstreams.protocol_saml')}
                    </td>
                    <td>
                      <StateBadge state={upstream.enabled ? 'healthy' : 'inactive'}>
                        {upstream.enabled ? t('upstreams.enabled') : t('upstreams.disabled')}
                      </StateBadge>
                    </td>
                    <td>
                      {/* Who may sign in changes with this one, so it is never the quiet word. */}
                      {upstream.createUsers ? (
                        <Status tone="warning">{t('upstreams.jit_on')}</Status>
                      ) : (
                        <span className="text-muted">{t('upstreams.jit_off')}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      )}
      {data && (
        <div className="mt-5">
          <SignInRoutingRules upstreams={data.upstreams} />
        </div>
      )}
    </>
  );
}
