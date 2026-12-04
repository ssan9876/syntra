import { useEffect, useState } from 'react';
import { Alert, Button, Check, Field, Identifier, Panel, Select, SkeletonRows, useToast } from '@syntra/ui';
import type { LdapConfigResponse } from '@syntra/contracts';
import { ApiError, api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { formFieldErrors } from './RecordPanel.js';

const SOURCES = ['login', 'email', 'displayName', 'givenName', 'familyName', 'externalId'] as const;
type Source = (typeof SOURCES)[number];
type Row = { attribute: string; source: Source };

/**
 * An LDAP application's directory: its base DN, which person fields its
 * entries carry, and whether a bind also takes the primary password.
 */
export function ApplicationLdap({ applicationId }: { applicationId: string }) {
  const t = useConsoleT();
  const can = useCan();
  const toast = useToast();
  const mayManage = can('access.manage');
  const [config, setConfig] = useState<LdapConfigResponse | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [baseDn, setBaseDn] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [primary, setPrimary] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const adopt = (c: LdapConfigResponse) => {
    setConfig(c);
    setBaseDn(c.baseDn);
    setRows(Object.entries(c.attributeMapping).map(([attribute, source]) => ({ attribute, source })));
    setPrimary(c.primaryPasswordAllowed);
  };

  useEffect(() => {
    api<LdapConfigResponse>(`/api/admin/applications/${applicationId}/ldap`).then(adopt, (cause: unknown) => {
      if (cause instanceof ApiError && cause.problem.status === 404) setConfig(null);
      else setLoadFailed(true);
    });
  }, [applicationId]);

  async function save() {
    setBusy(true);
    setErrors({});
    setProblem(null);
    try {
      const body = {
        ...(baseDn.trim() ? { baseDn: baseDn.trim() } : {}),
        ...(config ? { attributeMapping: Object.fromEntries(rows.filter((r) => r.attribute.trim()).map((r) => [r.attribute.trim(), r.source])) } : {}),
        primaryPasswordAllowed: primary,
      };
      adopt(await api<LdapConfigResponse>(`/api/admin/applications/${applicationId}/ldap`, { method: 'PUT', body: JSON.stringify(body) }));
      toast({ tone: 'success', title: t('ldap.saved') });
    } catch (cause) {
      const marked = formFieldErrors(cause);
      if (Object.keys(marked).length > 0) setErrors(marked);
      setProblem(problemMessage(cause, t('ldap.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  if (loadFailed) return <Panel title={t('ldap.title')}><Alert tone="danger">{t('ldap.load_failed')}</Alert></Panel>;
  if (config === undefined) return <Panel title={t('ldap.title')}><SkeletonRows rows={3} /></Panel>;

  return (
    <Panel title={t('ldap.title')} bodyClassName="p-4 space-y-4">
      {problem && <Alert tone="danger">{problem}</Alert>}
      {config === null && <Alert tone="info">{t('ldap.not_configured')}</Alert>}

      <Field
        name="baseDn"
        label={t('ldap.base_dn')}
        value={baseDn}
        onChange={setBaseDn}
        error={errors.baseDn}
        readOnly={!mayManage}
        className="max-w-xl"
      />

      {config && (
        <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_1fr]">
          <dt className="font-medium text-ink">{t('ldap.person_bind_dn')}</dt>
          <dd>
            <Identifier value={config.personBindDn} />
          </dd>
          <dt className="font-medium text-ink">{t('ldap.service_bind_dn')}</dt>
          <dd>
            <Identifier value={config.serviceBindDn} />
          </dd>
        </dl>
      )}

      {config && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-ink">{t('ldap.attributes')}</legend>
          {errors.attributeMapping && <Alert tone="danger">{errors.attributeMapping}</Alert>}
          {rows.map((row, index) => (
            <div key={index} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <Field
                name={`attribute-${index}`}
                label={t('ldap.col_attribute')}
                value={row.attribute}
                readOnly={!mayManage}
                onChange={(attribute) => setRows((current) => current.map((r, i) => (i === index ? { ...r, attribute } : r)))}
              />
              <Select
                name={`source-${index}`}
                label={t('ldap.col_source')}
                value={row.source}
                disabled={!mayManage}
                onChange={(source) => setRows((current) => current.map((r, i) => (i === index ? { ...r, source: source as Source } : r)))}
                options={SOURCES.map((s) => ({ value: s, label: t(`ldap.source_${s}`) }))}
              />
              {mayManage && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setRows((current) => current.filter((_, i) => i !== index))}
                >
                  {t('ldap.remove_attribute', { attribute: row.attribute || '…' })}
                </Button>
              )}
            </div>
          ))}
          {mayManage && (
            <Button variant="secondary" size="sm" onClick={() => setRows((current) => [...current, { attribute: '', source: 'email' }])}>
              {t('ldap.add_attribute')}
            </Button>
          )}
        </fieldset>
      )}

      <Check
        name="primaryPasswordAllowed"
        checked={primary}
        onChange={setPrimary}
        disabled={!mayManage}
        label={t('ldap.primary_password')}
        warning={primary ? t('ldap.primary_password_on') : undefined}
      />

      {mayManage && (
        <Button variant="primary" loading={busy} onClick={() => void save()}>
          {t('ldap.save')}
        </Button>
      )}
    </Panel>
  );
}
