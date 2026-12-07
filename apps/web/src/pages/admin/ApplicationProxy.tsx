import { useEffect, useState } from 'react';
import { Alert, Button, Check, Field, Identifier, Panel, Select, SkeletonRows, useToast } from '@syntra/ui';
import type { ProxyConfigResponse } from '@syntra/contracts';
import { ApiError, api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { formFieldErrors } from './RecordPanel.js';
import { PROXY_KINDS, proxySnippet, type ProxyKind } from './proxy-snippets.js';

const HEADER_FIELDS = ['userHeader', 'emailHeader', 'nameHeader', 'groupsHeader'] as const;
type HeaderField = (typeof HEADER_FIELDS)[number];
const HEADER_DEFAULTS: Record<HeaderField, string> = {
  userHeader: 'Remote-User',
  emailHeader: 'Remote-Email',
  nameHeader: 'Remote-Name',
  groupsHeader: 'Remote-Groups',
};
const HEADER_LABEL = {
  userHeader: 'proxy.user_header',
  emailHeader: 'proxy.email_header',
  nameHeader: 'proxy.name_header',
  groupsHeader: 'proxy.groups_header',
} as const satisfies Record<HeaderField, string>;
/** An example address, not text: the same in every language. */
const EXAMPLE_URL = 'https://wiki.example.com';
const KIND_LABEL: Record<ProxyKind, string> = { nginx: 'nginx', traefik: 'Traefik', caddy: 'Caddy' };

/**
 * A Proxy (forward-auth) application: the address the reverse proxy serves
 * it at, the identity headers, how long a sign-in lasts there, the proxy
 * secret, and configuration to copy into nginx, Traefik or Caddy.
 */
export function ApplicationProxy({ applicationId, slug }: { applicationId: string; slug: string }) {
  const t = useConsoleT();
  const can = useCan();
  const toast = useToast();
  const mayManage = can('access.manage');
  const [config, setConfig] = useState<ProxyConfigResponse | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [externalUrl, setExternalUrl] = useState('');
  const [headers, setHeaders] = useState<Record<HeaderField, string>>(HEADER_DEFAULTS);
  const [minutes, setMinutes] = useState('60');
  const [rotate, setRotate] = useState(false);
  /** The proxy secret, while the save that issued it is on screen. */
  const [secret, setSecret] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const adopt = (c: ProxyConfigResponse) => {
    setConfig(c);
    setExternalUrl(c.externalUrl);
    setHeaders({ userHeader: c.userHeader, emailHeader: c.emailHeader, nameHeader: c.nameHeader, groupsHeader: c.groupsHeader });
    setMinutes(String(c.sessionMinutes));
  };

  useEffect(() => {
    api<ProxyConfigResponse>(`/api/admin/applications/${applicationId}/proxy`).then(adopt, (cause: unknown) => {
      if (cause instanceof ApiError && cause.problem.status === 404) setConfig(null);
      else setLoadFailed(true);
    });
  }, [applicationId]);

  async function save() {
    setBusy(true);
    setErrors({});
    setProblem(null);
    try {
      const parsed = Number(minutes);
      const body = {
        externalUrl: externalUrl.trim(),
        ...Object.fromEntries(HEADER_FIELDS.map((field) => [field, headers[field].trim()])),
        ...(Number.isInteger(parsed) ? { sessionMinutes: parsed } : {}),
        ...(rotate ? { rotateSecret: true } : {}),
      };
      const saved = await api<ProxyConfigResponse>(`/api/admin/applications/${applicationId}/proxy`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      adopt(saved);
      setSecret(saved.secret ?? null);
      setRotate(false);
      toast({ tone: 'success', title: t('proxy.saved') });
    } catch (cause) {
      const marked = formFieldErrors(cause);
      if (Object.keys(marked).length > 0) setErrors(marked);
      setProblem(problemMessage(cause, t('proxy.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  if (loadFailed) {
    return (
      <Panel title={t('proxy.title')}>
        <Alert tone="danger">{t('proxy.load_failed')}</Alert>
      </Panel>
    );
  }
  if (config === undefined) {
    return (
      <Panel title={t('proxy.title')}>
        <SkeletonRows rows={3} />
      </Panel>
    );
  }

  return (
    <Panel title={t('proxy.title')} bodyClassName="p-4 space-y-4">
      {problem && <Alert tone="danger">{problem}</Alert>}
      {config === null && <Alert tone="info">{t('proxy.not_configured')}</Alert>}

      <div className="grid max-w-4xl gap-4 sm:grid-cols-2">
        <Field
          name="externalUrl"
          label={t('proxy.external_url')}
          value={externalUrl}
          onChange={setExternalUrl}
          placeholder={EXAMPLE_URL}
          error={errors.externalUrl}
          readOnly={!mayManage}
          className="sm:col-span-2"
        />
        {HEADER_FIELDS.map((field) => (
          <Field
            key={field}
            name={field}
            label={t(HEADER_LABEL[field])}
            value={headers[field]}
            onChange={(value) => setHeaders((current) => ({ ...current, [field]: value }))}
            error={errors[field]}
            readOnly={!mayManage}
          />
        ))}
        <Field
          name="sessionMinutes"
          label={t('proxy.session_minutes')}
          type="number"
          min={5}
          max={1440}
          value={minutes}
          onChange={setMinutes}
          error={errors.sessionMinutes}
          readOnly={!mayManage}
        />
      </div>

      {config && mayManage && (
        <Check
          name="rotateSecret"
          checked={rotate}
          onChange={setRotate}
          label={t('proxy.rotate_secret')}
          warning={rotate ? t('proxy.rotate_secret_on') : undefined}
        />
      )}

      {mayManage && (
        <Button variant="primary" loading={busy} onClick={() => void save()}>
          {t('proxy.save')}
        </Button>
      )}

      {secret && (
        <div className="space-y-2">
          <Alert tone="warning">{t('proxy.secret_once')}</Alert>
          <Field
            label={t('proxy.secret')}
            value={secret}
            onChange={() => undefined}
            readOnly
            className="max-w-xl"
          />
        </div>
      )}

      {config && <ProxySnippets config={config} slug={slug} secret={secret} />}
    </Panel>
  );
}

/**
 * The addresses and the configuration to copy into the reverse proxy, with
 * the proxy secret filled in while the save that issued it is on screen.
 */
export function ProxySnippets({
  config,
  slug,
  secret,
}: {
  config: ProxyConfigResponse;
  slug: string;
  secret: string | null;
}) {
  const t = useConsoleT();
  const toast = useToast();
  const [kind, setKind] = useState<ProxyKind>('nginx');
  const [copyFailed, setCopyFailed] = useState(false);
  const snippet = proxySnippet(kind, { ...config, slug, secret });

  async function copy() {
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(snippet);
      toast({ tone: 'success', title: t('proxy.snippet_copied') });
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <div className="space-y-4">
      <dl className="grid gap-2 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="font-medium text-ink">{t('proxy.verify_url')}</dt>
        <dd>
          <Identifier value={config.verifyUrl} />
        </dd>
        <dt className="font-medium text-ink">{t('proxy.verify_redirect_url')}</dt>
        <dd>
          <Identifier value={config.verifyRedirectUrl} />
        </dd>
        <dt className="font-medium text-ink">{t('proxy.route_to_syntra')}</dt>
        <dd>
          <Identifier value={`${config.pathPrefix}/`} />
        </dd>
        <dt className="font-medium text-ink">{t('proxy.secret_header')}</dt>
        <dd>
          <Identifier value={config.secretHeader} />
        </dd>
        <dt className="font-medium text-ink">{t('proxy.sign_out_url')}</dt>
        <dd>
          <Identifier value={config.signOutUrl} />
        </dd>
      </dl>

      <div className="space-y-2">
        <div className="flex flex-wrap items-end gap-2">
          <Select
            name="proxyKind"
            label={t('proxy.snippet_for')}
            value={kind}
            onChange={(value) => setKind(value as ProxyKind)}
            options={PROXY_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
            className="w-48"
          />
          <Button variant="secondary" onClick={() => void copy()}>
            {t('proxy.snippet_copy')}
          </Button>
        </div>
        <div aria-live="polite">{copyFailed && <Alert tone="warning">{t('proxy.snippet_copy_failed')}</Alert>}</div>
        <pre
          aria-label={t('proxy.snippet_label', { proxy: KIND_LABEL[kind] })}
          className="max-h-96 overflow-auto rounded-control bg-surface-2 p-3 text-xs text-ink"
        >
          {snippet}
        </pre>
        <p className="text-sm text-muted">{t(secret ? 'proxy.snippet_upstream' : 'proxy.snippet_placeholders')}</p>
      </div>
    </div>
  );
}
