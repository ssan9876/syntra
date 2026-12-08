import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  Alert,
  Button,
  Check,
  Field,
  FormActions,
  Identifier,
  Panel,
  Select,
  SkeletonRows,
  StateBadge,
  Status,
  Textarea,
  useToast,
} from '@syntra/ui';
import type { UpstreamTestResponse } from '@syntra/contracts';
import { PageFacts, PageHeader } from './PageHeader.js';
import { useApiResource } from './hooks.js';
import { formFieldErrors } from './RecordPanel.js';
import { draftKey, rebaseDraft } from './DraftState.js';
import { DeleteButton } from './DeleteButton.js';
import { useUnsavedGuard } from './useUnsavedGuard.js';
import { UpstreamGroupMappings } from './UpstreamGroupMappings.js';
import { api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useConsoleT, type ConsoleT } from '../../i18n/console/index.js';
import { useLocale } from '../../i18n/LocaleProvider.js';

/** `GET /api/admin/upstreams/:id`. */
export interface UpstreamDetail {
  id: string;
  slug: string;
  name: string;
  protocol: 'oidc' | 'saml';
  enabled: boolean;
  issuerUrl: string | null;
  clientId: string | null;
  scopes: string[];
  idpEntityId: string | null;
  ssoUrl: string | null;
  idpSloUrl: string | null;
  ssoBinding: 'HTTP-Redirect' | 'HTTP-POST';
  idpCertificates: string[];
  wantAssertionsSigned: boolean;
  loginAttribute: string;
  emailAttribute: string;
  displayNameAttribute: string;
  groupsAttribute: string | null;
  createUsers: boolean;
  allowLoginAdoption: boolean;
  refreshOnLogin: boolean;
  defaultOrgUnitId: string | null;
  hasClientSecret: boolean;
  linkCount: number;
  membershipCount: number;
  routingRules: Array<{ id: string; name: string; enabled: boolean }>;
  verifiedEmailDomains: string[];
  serviceProvider: {
    redirectUri?: string;
    entityId?: string;
    acsUrl?: string;
    metadataUrl?: string;
  };
}

/** What the form edits. Text where the API takes a list, so a box holds it. */
interface Draft {
  name: string;
  slug: string;
  protocol: 'oidc' | 'saml';
  enabled: boolean;
  issuerUrl: string;
  clientId: string;
  /** Empty keeps the stored secret. Never filled from the server. */
  clientSecret: string;
  scopes: string;
  idpEntityId: string;
  ssoUrl: string;
  idpSloUrl: string;
  ssoBinding: 'HTTP-Redirect' | 'HTTP-POST';
  certificates: string;
  wantAssertionsSigned: boolean;
  loginAttribute: string;
  emailAttribute: string;
  displayNameAttribute: string;
  groupsAttribute: string;
  createUsers: boolean;
  allowLoginAdoption: boolean;
  refreshOnLogin: boolean;
}

/** The API's defaults, so a new provider starts where the API would. */
const NEW: Draft = {
  name: '',
  slug: '',
  protocol: 'oidc',
  enabled: true,
  issuerUrl: '',
  clientId: '',
  clientSecret: '',
  scopes: 'openid profile email',
  idpEntityId: '',
  ssoUrl: '',
  idpSloUrl: '',
  ssoBinding: 'HTTP-Redirect',
  certificates: '',
  wantAssertionsSigned: true,
  loginAttribute: 'preferred_username',
  emailAttribute: 'email',
  displayNameAttribute: 'name',
  groupsAttribute: '',
  createUsers: false,
  allowLoginAdoption: false,
  refreshOnLogin: true,
};

const draftOf = (u: UpstreamDetail): Draft => ({
  name: u.name,
  slug: u.slug,
  protocol: u.protocol,
  enabled: u.enabled,
  issuerUrl: u.issuerUrl ?? '',
  clientId: u.clientId ?? '',
  clientSecret: '',
  scopes: u.scopes.join(' '),
  idpEntityId: u.idpEntityId ?? '',
  ssoUrl: u.ssoUrl ?? '',
  idpSloUrl: u.idpSloUrl ?? '',
  ssoBinding: u.ssoBinding,
  certificates: u.idpCertificates.join('\n'),
  wantAssertionsSigned: u.wantAssertionsSigned,
  loginAttribute: u.loginAttribute,
  emailAttribute: u.emailAttribute,
  displayNameAttribute: u.displayNameAttribute,
  groupsAttribute: u.groupsAttribute ?? '',
  createUsers: u.createUsers,
  allowLoginAdoption: u.allowLoginAdoption,
  refreshOnLogin: u.refreshOnLogin,
});

const orNull = (value: string) => (value.trim() === '' ? null : value.trim());

/** Each PEM block in a box that may hold several. */
const pems = (blob: string) =>
  blob.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];

/**
 * The whole record, as `POST /api/admin/upstreams` replaces it. The default
 * org unit has no control here and goes back as it came.
 */
function bodyOf(draft: Draft, defaultOrgUnitId: string | null) {
  return {
    slug: draft.slug.trim(),
    name: draft.name.trim(),
    protocol: draft.protocol,
    enabled: draft.enabled,
    issuerUrl: orNull(draft.issuerUrl),
    clientId: orNull(draft.clientId),
    ...(draft.clientSecret !== '' ? { clientSecret: draft.clientSecret } : {}),
    scopes: draft.scopes.split(/[\s,]+/).filter(Boolean),
    idpEntityId: orNull(draft.idpEntityId),
    ssoUrl: orNull(draft.ssoUrl),
    idpSloUrl: orNull(draft.idpSloUrl),
    ssoBinding: draft.ssoBinding,
    idpCertificates: pems(draft.certificates),
    wantAssertionsSigned: draft.wantAssertionsSigned,
    loginAttribute: draft.loginAttribute.trim(),
    emailAttribute: draft.emailAttribute.trim(),
    displayNameAttribute: draft.displayNameAttribute.trim(),
    groupsAttribute: orNull(draft.groupsAttribute),
    createUsers: draft.createUsers,
    allowLoginAdoption: draft.allowLoginAdoption,
    refreshOnLogin: draft.refreshOnLogin,
    defaultOrgUnitId,
  };
}

/** A slug from a name: lower case, digits and hyphens. */
const slugOf = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

/** One upstream identity provider: its settings, a test, its group mapping. */
export function UpstreamDetailPage() {
  const { id } = useParams<{ id: string }>();
  const isNew = id === undefined || id === 'new';
  const t = useConsoleT();
  const can = useCan();
  const mayManage = can('access.manage');
  const toast = useToast();
  const navigate = useNavigate();

  const { data: loaded, error, reload } = useApiResource<UpstreamDetail>(
    isNew ? null : `/api/admin/upstreams/${id}`,
  );

  const [draft, setDraft] = useState<Draft>(NEW);
  const [baseline, setBaseline] = useState<Draft>(NEW);
  const [slugTouched, setSlugTouched] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mappingsDirty, setMappingsDirty] = useState(false);

  // A reload (after a save, or after the group mapping removed memberships)
  // keeps whatever the reader has typed and not saved.
  useEffect(() => {
    if (!loaded) return;
    const next = draftOf(loaded);
    setDraft((current) => rebaseDraft(current, baseline, next));
    setBaseline(next);
    // Only a new read rebases; `baseline` is what it rebases from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  const dirty = draftKey(draft) !== draftKey(baseline);
  const unsaved = useUnsavedGuard(dirty || mappingsDirty);

  const set = <K extends keyof Draft>(key: K) => (value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const setName = (name: string) =>
    setDraft((current) => ({
      ...current,
      name,
      ...(isNew && !slugTouched ? { slug: slugOf(name) } : {}),
    }));

  async function save() {
    setBusy(true);
    setErrors({});
    setProblem(null);
    try {
      const saved = await api<{ id: string }>('/api/admin/upstreams', {
        method: 'POST',
        body: JSON.stringify(bodyOf(draft, loaded?.defaultOrgUnitId ?? null)),
      });
      toast({ tone: 'success', title: t('upstreams.saved') });
      // Stored now; the box never shows it again.
      setDraft((current) => ({ ...current, clientSecret: '' }));
      if (isNew) {
        unsaved.allowNextNavigation();
        navigate(`/admin/identity-providers/${saved.id}`);
        return;
      }
      reload();
    } catch (cause) {
      const marked = formFieldErrors(cause);
      if (marked.idpCertificates) marked.certificates = marked.idpCertificates;
      setErrors(marked);
      setProblem(problemMessage(cause, t('upstreams.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  if (error) {
    return (
      <>
        <PageHeader title={t('upstreams.title')} />
        <Alert tone="danger">{error}</Alert>
      </>
    );
  }
  if (!isNew && !loaded) {
    return (
      <>
        <PageHeader title={t('upstreams.title')} />
        <Panel>
          <SkeletonRows rows={6} />
        </Panel>
      </>
    );
  }

  const oidc = draft.protocol === 'oidc';
  const readOnly = !mayManage;
  const domains = loaded?.verifiedEmailDomains ?? [];

  return (
    <>
      <PageHeader
        title={isNew ? t('upstreams.new_title') : loaded!.name}
        status={
          loaded ? (
            <StateBadge state={loaded.enabled ? 'healthy' : 'inactive'}>
              {loaded.enabled ? t('upstreams.enabled') : t('upstreams.disabled')}
            </StateBadge>
          ) : undefined
        }
      />
      {unsaved.prompt}

      {loaded && (
        <PageFacts
          facts={[
            { label: t('upstreams.fact_slug'), value: <Identifier value={loaded.slug} copy={false} /> },
            { label: t('upstreams.fact_links'), value: loaded.linkCount },
            { label: t('upstreams.fact_memberships'), value: loaded.membershipCount },
            {
              label: t('upstreams.fact_rules'),
              value:
                loaded.routingRules.length === 0 ? (
                  t('upstreams.rules_none')
                ) : (
                  <Link to="/admin/identity-providers" className="underline-offset-2 hover:underline">
                    {loaded.routingRules.map((rule) => rule.name).join(', ')}
                  </Link>
                ),
            },
          ]}
        />
      )}

      <div className="space-y-5">
        <Panel title={t('upstreams.section_provider')} bodyClassName="p-4 space-y-4">
          {problem && <Alert tone="danger">{problem}</Alert>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              name="name"
              label={t('upstreams.name')}
              value={draft.name}
              onChange={setName}
              error={errors.name}
              readOnly={readOnly}
              required
            />
            {isNew ? (
              <Field
                name="slug"
                label={t('upstreams.slug')}
                value={draft.slug}
                onChange={(slug) => {
                  setSlugTouched(true);
                  set('slug')(slug);
                }}
                error={errors.slug}
                spellCheck={false}
                autoComplete="off"
                required
              />
            ) : null}
            {isNew ? (
              <Select
                name="protocol"
                label={t('upstreams.protocol')}
                value={draft.protocol}
                onChange={(value) => set('protocol')(value === 'saml' ? 'saml' : 'oidc')}
                options={[
                  { value: 'oidc', label: t('upstreams.protocol_oidc') },
                  { value: 'saml', label: t('upstreams.protocol_saml') },
                ]}
              />
            ) : null}
          </div>
          <Check
            name="enabled"
            checked={draft.enabled}
            onChange={set('enabled')}
            disabled={readOnly}
            label={t('upstreams.enabled_label')}
          />

          {oidc ? (
            <fieldset className="space-y-4">
              <legend className="mb-2 text-sm font-semibold text-ink">{t('upstreams.protocol_oidc')}</legend>
              <Field
                name="issuerUrl"
                label={t('upstreams.issuer_url')}
                value={draft.issuerUrl}
                onChange={set('issuerUrl')}
                error={errors.issuerUrl}
                readOnly={readOnly}
                inputMode="url"
                spellCheck={false}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  name="clientId"
                  label={t('upstreams.client_id')}
                  value={draft.clientId}
                  onChange={set('clientId')}
                  error={errors.clientId}
                  readOnly={readOnly}
                  spellCheck={false}
                />
                <Field
                  name="clientSecret"
                  type="password"
                  label={t('upstreams.client_secret')}
                  value={draft.clientSecret}
                  onChange={set('clientSecret')}
                  error={errors.clientSecret}
                  readOnly={readOnly}
                  autoComplete="new-password"
                  placeholder={loaded?.hasClientSecret ? t('upstreams.client_secret_stored') : undefined}
                />
              </div>
              <Field
                name="scopes"
                label={t('upstreams.scopes')}
                value={draft.scopes}
                onChange={set('scopes')}
                error={errors.scopes}
                readOnly={readOnly}
                spellCheck={false}
              />
            </fieldset>
          ) : (
            <fieldset className="space-y-4">
              <legend className="mb-2 text-sm font-semibold text-ink">{t('upstreams.protocol_saml')}</legend>
              <Field
                name="idpEntityId"
                label={t('upstreams.idp_entity_id')}
                value={draft.idpEntityId}
                onChange={set('idpEntityId')}
                error={errors.idpEntityId}
                readOnly={readOnly}
                spellCheck={false}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  name="ssoUrl"
                  label={t('upstreams.sso_url')}
                  value={draft.ssoUrl}
                  onChange={set('ssoUrl')}
                  error={errors.ssoUrl}
                  readOnly={readOnly}
                  inputMode="url"
                  spellCheck={false}
                />
                <Select
                  name="ssoBinding"
                  label={t('upstreams.sso_binding')}
                  value={draft.ssoBinding}
                  onChange={(value) =>
                    set('ssoBinding')(value === 'HTTP-POST' ? 'HTTP-POST' : 'HTTP-Redirect')
                  }
                  disabled={readOnly}
                  options={[
                    { value: 'HTTP-Redirect', label: 'HTTP-Redirect' },
                    { value: 'HTTP-POST', label: 'HTTP-POST' },
                  ]}
                />
              </div>
              <Field
                name="idpSloUrl"
                label={t('upstreams.slo_url')}
                value={draft.idpSloUrl}
                onChange={set('idpSloUrl')}
                error={errors.idpSloUrl}
                readOnly={readOnly}
                inputMode="url"
                spellCheck={false}
              />
              <Textarea
                name="certificates"
                label={t('upstreams.certificates')}
                value={draft.certificates}
                onChange={set('certificates')}
                error={errors.certificates}
                readOnly={readOnly}
                rows={6}
                mono
                spellCheck={false}
              />
              <Check
                name="wantAssertionsSigned"
                checked={draft.wantAssertionsSigned}
                onChange={set('wantAssertionsSigned')}
                disabled={readOnly}
                label={t('upstreams.want_signed')}
                warning={draft.wantAssertionsSigned ? undefined : t('upstreams.want_signed_off')}
              />
            </fieldset>
          )}

          <fieldset className="space-y-4">
            <legend className="mb-2 text-sm font-semibold text-ink">{t('upstreams.section_attributes')}</legend>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                name="loginAttribute"
                label={t('upstreams.login_attribute')}
                value={draft.loginAttribute}
                onChange={set('loginAttribute')}
                error={errors.loginAttribute}
                readOnly={readOnly}
                spellCheck={false}
              />
              <Field
                name="emailAttribute"
                label={t('upstreams.email_attribute')}
                value={draft.emailAttribute}
                onChange={set('emailAttribute')}
                error={errors.emailAttribute}
                readOnly={readOnly}
                spellCheck={false}
              />
              <Field
                name="displayNameAttribute"
                label={t('upstreams.display_name_attribute')}
                value={draft.displayNameAttribute}
                onChange={set('displayNameAttribute')}
                error={errors.displayNameAttribute}
                readOnly={readOnly}
                spellCheck={false}
              />
              <Field
                name="groupsAttribute"
                label={t('upstreams.groups_attribute')}
                value={draft.groupsAttribute}
                onChange={set('groupsAttribute')}
                error={errors.groupsAttribute}
                readOnly={readOnly}
                spellCheck={false}
              />
            </div>
          </fieldset>

          <fieldset className="space-y-3">
            <legend className="mb-2 text-sm font-semibold text-ink">{t('upstreams.section_accounts')}</legend>
            <Check
              name="createUsers"
              checked={draft.createUsers}
              onChange={set('createUsers')}
              disabled={readOnly}
              label={t('upstreams.create_users')}
              warning={
                draft.createUsers
                  ? domains.length > 0
                    ? t('upstreams.create_users_domains', { domains: domains.join(', ') })
                    : t('upstreams.create_users_no_domains')
                  : undefined
              }
            />
            <Check
              name="allowLoginAdoption"
              checked={draft.allowLoginAdoption}
              onChange={set('allowLoginAdoption')}
              disabled={readOnly}
              label={t('upstreams.adoption')}
              warning={draft.allowLoginAdoption ? t('upstreams.adoption_on') : undefined}
            />
            <Check
              name="refreshOnLogin"
              checked={draft.refreshOnLogin}
              onChange={set('refreshOnLogin')}
              disabled={readOnly}
              label={t('upstreams.refresh')}
            />
          </fieldset>

          {mayManage && (
            <FormActions
              status={
                dirty ? (
                  <Status tone="neutral" glyph="dot">
                    {t('upstreams.unsaved')}
                  </Status>
                ) : undefined
              }
            >
              <Button variant="primary" loading={busy} onClick={() => void save()}>
                {t('upstreams.save')}
              </Button>
            </FormActions>
          )}
        </Panel>

        {loaded && <ServiceProviderPanel upstream={loaded} t={t} />}
        {loaded && mayManage && <TestPanel upstream={loaded} stale={dirty} />}
        {loaded && (
          <UpstreamGroupMappings
            upstreamId={loaded.id}
            groupsAttribute={loaded.groupsAttribute}
            mayManage={mayManage}
            onDirtyChange={setMappingsDirty}
            onSaved={reload}
          />
        )}

        {loaded && mayManage && (
          <div className="flex justify-end">
            <DeleteButton
              path={`/api/admin/upstreams/${loaded.id}?ackLinks=${loaded.linkCount}&ackMemberships=${loaded.membershipCount}`}
              label={t('upstreams.delete_label')}
              confirmWord={loaded.slug}
              warning={t('upstreams.delete_warning', {
                links: String(loaded.linkCount),
                memberships: String(loaded.membershipCount),
              })}
              onDeleted={() => {
                unsaved.allowNextNavigation();
                navigate('/admin/identity-providers');
              }}
            />
          </div>
        )}
      </div>
    </>
  );
}

/** The addresses the administrator registers at the provider. */
function ServiceProviderPanel({ upstream, t }: { upstream: UpstreamDetail; t: ConsoleT }) {
  const sp = upstream.serviceProvider;
  const rows: Array<[string, string | undefined]> =
    upstream.protocol === 'oidc'
      ? [[t('upstreams.redirect_uri'), sp.redirectUri]]
      : [
          [t('upstreams.sp_entity_id'), sp.entityId],
          [t('upstreams.acs_url'), sp.acsUrl],
          [t('upstreams.metadata_url'), sp.metadataUrl],
        ];
  return (
    <Panel title={t('upstreams.sp_title')} bodyClassName="p-4">
      <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_1fr]">
        {rows.map(([label, value]) =>
          value ? (
            <div key={label} className="contents">
              <dt className="font-medium text-ink">{label}</dt>
              <dd>
                <Identifier value={value} />
              </dd>
            </div>
          ) : null,
        )}
      </dl>
    </Panel>
  );
}

const CHECK_LABEL = {
  discovery: 'upstreams.check_discovery',
  endpoints: 'upstreams.check_endpoints',
  signing_keys: 'upstreams.check_signing_keys',
  signing_algorithm: 'upstreams.check_signing_algorithm',
  client_secret: 'upstreams.check_client_secret',
  sso_url: 'upstreams.check_sso_url',
  certificates: 'upstreams.check_certificates',
} as const;

const STATUS = {
  ok: { state: 'healthy', key: 'upstreams.status_ok' },
  warning: { state: 'attention', key: 'upstreams.status_warning' },
  failed: { state: 'blocked', key: 'upstreams.status_failed' },
} as const;

/** Runs `POST /upstreams/:id/test` against the saved settings. */
function TestPanel({ upstream, stale }: { upstream: UpstreamDetail; stale: boolean }) {
  const t = useConsoleT();
  const { format } = useLocale();
  const [result, setResult] = useState<UpstreamTestResponse | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    setProblem(null);
    try {
      setResult(
        await api<UpstreamTestResponse>(`/api/admin/upstreams/${upstream.id}/test`, { method: 'POST' }),
      );
    } catch (cause) {
      setResult(null);
      setProblem(problemMessage(cause, t('upstreams.test_error')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title={t('upstreams.test_title')}
      bodyClassName="p-4 space-y-3"
      actions={
        <Button size="sm" variant="secondary" loading={busy} onClick={() => void run()}>
          {t('upstreams.test_run')}
        </Button>
      }
    >
      {problem && <Alert tone="danger">{problem}</Alert>}
      {result && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <StateBadge state={result.ok ? 'healthy' : 'blocked'}>
              {result.ok ? t('upstreams.test_ok') : t('upstreams.test_failed')}
            </StateBadge>
            {stale && <StateBadge state="attention">{t('upstreams.test_stale')}</StateBadge>}
          </div>
          <ul className="space-y-1.5 text-sm">
            {result.checks.map((check) => (
              <li key={check.check} className="flex flex-wrap items-baseline gap-2">
                <StateBadge state={STATUS[check.status].state}>{t(STATUS[check.status].key)}</StateBadge>
                <span className="font-medium text-ink">{t(CHECK_LABEL[check.check])}</span>
                {check.message && <span className="text-muted">{check.message}</span>}
              </li>
            ))}
          </ul>
          {result.discovered && (
            <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_1fr]">
              <dt className="font-medium text-ink">{t('upstreams.issuer_url')}</dt>
              <dd>
                <Identifier value={result.discovered.issuer} />
              </dd>
            </dl>
          )}
          {result.certificates.length > 0 && (
            <ul className="space-y-1 text-sm">
              {result.certificates.map((cert, index) => (
                <li key={index} className="flex flex-wrap items-baseline gap-2">
                  <span className="text-ink">{cert.subject ?? t('upstreams.cert_unreadable')}</span>
                  {cert.notAfter && (
                    <span className={cert.expired ? 'text-danger' : 'text-muted'}>
                      {cert.expired
                        ? t('upstreams.cert_expired', { date: format.date(cert.notAfter) })
                        : t('upstreams.cert_expires', { date: format.date(cert.notAfter) })}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Panel>
  );
}
