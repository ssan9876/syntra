import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, Check, Field, Panel, Select, SkeletonRows, StateBadge, useToast } from '@syntra/ui';
import type { KerberosSettingsResponse } from '@syntra/contracts';
import { api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { PageHeader } from './PageHeader.js';
import { formFieldErrors } from './RecordPanel.js';

const MAX_KEYTAB_BYTES = 64 * 1024;
const EXAMPLE_REALM = 'CORP.EXAMPLE.COM';
const EXAMPLE_SPN = 'HTTP/sso.corp.example.com';

type MatchBy = KerberosSettingsResponse['matchBy'];

function base64(bytes: ArrayBuffer): string {
  let binary = '';
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Windows sign-in (Kerberos): realm, service principal, the directory source
 * accounts come from, and the service keytab. Whether a browser is asked at
 * all is a rule in Authentication policy.
 */
export function WindowsSignInPage() {
  const t = useConsoleT();
  const can = useCan();
  const toast = useToast();
  const mayManage = can('access.manage');
  const sources = useApiResource<{ sources: Array<{ id: string; name: string; type: string }> }>(
    can('sync.read') ? '/api/admin/sources' : null,
  );

  const [settings, setSettings] = useState<KerberosSettingsResponse | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [realm, setRealm] = useState('');
  const [servicePrincipal, setServicePrincipal] = useState('');
  const [directorySourceId, setDirectorySourceId] = useState('');
  const [matchBy, setMatchBy] = useState<MatchBy>('samAccountName');
  const [skipped, setSkipped] = useState<KerberosSettingsResponse['skipped']>(undefined);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'upload' | 'remove' | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const adopt = (s: KerberosSettingsResponse) => {
    setSettings(s);
    setEnabled(s.enabled);
    setRealm(s.realm);
    setServicePrincipal(s.servicePrincipal);
    setDirectorySourceId(s.directorySourceId ?? '');
    setMatchBy(s.matchBy);
  };

  useEffect(() => {
    api<KerberosSettingsResponse>('/api/admin/kerberos').then(adopt, () => setLoadFailed(true));
  }, []);

  async function run(kind: 'save' | 'upload' | 'remove', fallback: string, action: () => Promise<void>) {
    setBusy(kind);
    setErrors({});
    setProblem(null);
    try {
      await action();
    } catch (cause) {
      const marked = formFieldErrors(cause);
      if (Object.keys(marked).length > 0) setErrors(marked);
      setProblem(problemMessage(cause, fallback));
    } finally {
      setBusy(null);
    }
  }

  const save = () =>
    run('save', t('kerberos.not_saved'), async () => {
      adopt(
        await api<KerberosSettingsResponse>('/api/admin/kerberos', {
          method: 'PUT',
          body: JSON.stringify({
            enabled,
            realm: realm.trim(),
            servicePrincipal: servicePrincipal.trim(),
            directorySourceId: directorySourceId || null,
            matchBy,
          }),
        }),
      );
      toast({ tone: 'success', title: t('kerberos.saved') });
    });

  const upload = (file: File) =>
    run('upload', t('kerberos.keytab_not_uploaded'), async () => {
      if (file.size > MAX_KEYTAB_BYTES) {
        setErrors({ keytab: t('kerberos.keytab_too_large') });
        throw new Error(t('kerberos.keytab_too_large'));
      }
      const saved = await api<KerberosSettingsResponse>('/api/admin/kerberos/keytab', {
        method: 'PUT',
        body: JSON.stringify({ keytab: base64(await file.arrayBuffer()) }),
      });
      adopt(saved);
      setSkipped(saved.skipped);
      toast({ tone: 'success', title: t('kerberos.keytab_uploaded') });
    });

  const remove = () =>
    run('remove', t('kerberos.keytab_not_removed'), async () => {
      adopt(await api<KerberosSettingsResponse>('/api/admin/kerberos/keytab', { method: 'DELETE' }));
      setSkipped(undefined);
      toast({ tone: 'success', title: t('kerberos.keytab_removed') });
    });

  if (loadFailed) {
    return (
      <>
        <PageHeader title={t('kerberos.title')} />
        <Alert tone="danger">{t('kerberos.load_failed')}</Alert>
      </>
    );
  }
  if (!settings) {
    return (
      <>
        <PageHeader title={t('kerberos.title')} />
        <SkeletonRows rows={4} />
      </>
    );
  }

  const host = servicePrincipal.includes('/') ? servicePrincipal.slice(servicePrincipal.indexOf('/') + 1) : EXAMPLE_SPN.slice(5);
  const spn = servicePrincipal || EXAMPLE_SPN;
  const shownRealm = realm.toUpperCase() || EXAMPLE_REALM;
  const commands = [
    `setspn -S ${spn} svc-syntra`,
    `ktpass /princ ${spn}@${shownRealm} /mapuser svc-syntra /crypto AES256-SHA1 /ptype KRB5_NT_PRINCIPAL /pass * /out syntra.keytab`,
  ].join('\n');

  const sourceOptions = [
    { value: '', label: t('kerberos.no_source') },
    ...(sources.data?.sources ?? [])
      .filter((s) => s.type === 'ldap' || s.id === directorySourceId)
      .map((s) => ({ value: s.id, label: s.name })),
  ];
  if (directorySourceId && !sourceOptions.some((o) => o.value === directorySourceId)) {
    sourceOptions.push({ value: directorySourceId, label: directorySourceId });
  }

  return (
    <>
      <PageHeader
        title={t('kerberos.title')}
        status={
          settings.enabled ? (
            <StateBadge state="healthy">{t('kerberos.on')}</StateBadge>
          ) : (
            <StateBadge state="inactive">{t('kerberos.off')}</StateBadge>
          )
        }
      />

      {problem && (
        <div className="mb-4">
          <Alert tone="danger">{problem}</Alert>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title={t('kerberos.settings')} bodyClassName="space-y-4 p-4">
          <Field
            name="realm"
            label={t('kerberos.realm')}
            value={realm}
            onChange={setRealm}
            error={errors.realm}
            readOnly={!mayManage}
            placeholder={EXAMPLE_REALM}
          />
          <Field
            name="servicePrincipal"
            label={t('kerberos.service_principal')}
            value={servicePrincipal}
            onChange={setServicePrincipal}
            error={errors.servicePrincipal}
            readOnly={!mayManage}
            placeholder={EXAMPLE_SPN}
          />
          <Select
            name="directorySourceId"
            label={t('kerberos.directory_source')}
            value={directorySourceId}
            onChange={setDirectorySourceId}
            error={errors.directorySourceId}
            disabled={!mayManage}
            options={sourceOptions}
          />
          <Select
            name="matchBy"
            label={t('kerberos.match_by')}
            value={matchBy}
            onChange={(value) => setMatchBy(value as MatchBy)}
            error={errors.matchBy}
            disabled={!mayManage}
            options={[
              { value: 'samAccountName', label: t('kerberos.match_sam') },
              { value: 'userPrincipalName', label: t('kerberos.match_upn') },
            ]}
          />
          <Check
            name="enabled"
            checked={enabled}
            onChange={setEnabled}
            disabled={!mayManage}
            label={t('kerberos.enabled')}
          />
          {mayManage && (
            <Button variant="primary" loading={busy === 'save'} onClick={() => void save()}>
              {t('kerberos.save')}
            </Button>
          )}
        </Panel>

        <Panel title={t('kerberos.keytab')} bodyClassName="space-y-4 p-4">
          {errors.keytab && <Alert tone="danger">{errors.keytab}</Alert>}
          {settings.keys.length === 0 ? (
            <p className="text-sm text-muted">{t('kerberos.no_keys')}</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {settings.keys.map((key) => (
                <li key={`${key.principal}@${key.realm}/${key.kvno}/${key.etype}`} className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-ink">
                    {t('kerberos.key_line', { principal: `${key.principal}@${key.realm}`, kvno: key.kvno, etype: key.etype })}
                  </span>
                  {!key.matches && <StateBadge state="attention">{t('kerberos.key_other_principal')}</StateBadge>}
                </li>
              ))}
            </ul>
          )}
          {skipped && skipped.length > 0 && (
            <Alert tone="warning">
              {t('kerberos.skipped', { entries: skipped.map((s) => `${s.etype} (${s.kvno})`).join(', ') })}
            </Alert>
          )}
          {mayManage && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInput}
                type="file"
                accept=".keytab,application/octet-stream"
                className="sr-only"
                aria-label={t('kerberos.keytab_file')}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void upload(file);
                }}
              />
              <Button variant="secondary" size="sm" loading={busy === 'upload'} onClick={() => fileInput.current?.click()}>
                {t('kerberos.keytab_upload')}
              </Button>
              {settings.keys.length > 0 && (
                <Button variant="ghost" size="sm" loading={busy === 'remove'} onClick={() => void remove()}>
                  {t('kerberos.keytab_remove')}
                </Button>
              )}
            </div>
          )}
        </Panel>
      </div>

      <div className="mt-6">
        <Panel title={t('kerberos.setup')} bodyClassName="space-y-3 p-4 text-sm">
          <ol className="list-decimal space-y-3 pl-5">
            <li>
              {t('kerberos.step_keytab')}
              <pre className="mt-2 overflow-x-auto rounded bg-surface p-3 font-mono text-xs text-ink">{commands}</pre>
            </li>
            <li>
              {t('kerberos.step_rule')}{' '}
              <Link to="/admin/policy" className="link">
                {t('console.nav.policy')}
              </Link>
            </li>
            <li>{t('kerberos.step_test', { host })}</li>
          </ol>
        </Panel>
      </div>
    </>
  );
}
