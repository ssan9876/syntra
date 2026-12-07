import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, Check, Field, Identifier, Panel, SkeletonRows, Textarea, useToast } from '@syntra/ui';
import type { SshConfigResponse, SshServerTokenResponse } from '@syntra/contracts';
import { ApiError, api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { formFieldErrors } from './RecordPanel.js';
import { StepUpAlert, stepUpDetail } from './StepUpAlert.js';

const PLACEHOLDERS = '{login}, {emailLocalPart}, {externalId}, {application}';

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** The commands a server runs on a timer to fetch the CA keys and revoked keys. */
export function fetchCommands(config: Pick<SshConfigResponse, 'caKeysUrl' | 'revokedKeysUrl'>): string {
  const get = (url: string, file: string) =>
    `curl -fsS -H "Authorization: Bearer $SYNTRA_SSH_TOKEN" ${url} -o ${file}.new && mv ${file}.new ${file}`;
  return [get(config.caKeysUrl, '/etc/ssh/syntra_user_ca.pub'), get(config.revokedKeysUrl, '/etc/ssh/syntra_revoked_keys')].join('\n');
}

/**
 * An SSH application's certificate settings, the `sshd_config` lines for its
 * servers, and the token they fetch the CA keys and revoked keys with.
 */
export function ApplicationSsh({ applicationId, slug }: { applicationId: string; slug: string }) {
  const t = useConsoleT();
  const { format } = useLocale();
  const can = useCan();
  const toast = useToast();
  const mayManage = can('access.manage');
  const [config, setConfig] = useState<SshConfigResponse | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [templates, setTemplates] = useState('');
  const [fixed, setFixed] = useState('');
  const [hours, setHours] = useState('8');
  const [pty, setPty] = useState(true);
  const [portForwarding, setPortForwarding] = useState(false);
  const [agentForwarding, setAgentForwarding] = useState(false);
  const [x11Forwarding, setX11Forwarding] = useState(false);
  const [addresses, setAddresses] = useState('');
  const [freshFactor, setFreshFactor] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState<string | null>(null);

  const adopt = (c: SshConfigResponse) => {
    setConfig(c);
    setTemplates(c.principalTemplates.join('\n'));
    setFixed(c.fixedPrincipals.join('\n'));
    setHours(String(Math.round((c.maxLifetimeMinutes / 60) * 100) / 100));
    setPty(c.permitPty);
    setPortForwarding(c.permitPortForwarding);
    setAgentForwarding(c.permitAgentForwarding);
    setX11Forwarding(c.permitX11Forwarding);
    setAddresses(c.sourceAddresses.join('\n'));
    setFreshFactor(c.requireFreshFactor);
  };

  useEffect(() => {
    api<SshConfigResponse>(`/api/admin/applications/${applicationId}/ssh`).then(adopt, (cause: unknown) => {
      if (cause instanceof ApiError && cause.problem.status === 404) setConfig(null);
      else setLoadFailed(true);
    });
  }, [applicationId]);

  async function save() {
    setBusy(true);
    setErrors({});
    setProblem(null);
    try {
      const body = config
        ? {
            principalTemplates: lines(templates),
            fixedPrincipals: lines(fixed),
            maxLifetimeMinutes: Math.round(Number(hours.replace(',', '.')) * 60),
            permitPty: pty,
            permitPortForwarding: portForwarding,
            permitAgentForwarding: agentForwarding,
            permitX11Forwarding: x11Forwarding,
            sourceAddresses: lines(addresses),
            requireFreshFactor: freshFactor,
          }
        : {};
      adopt(await api<SshConfigResponse>(`/api/admin/applications/${applicationId}/ssh`, { method: 'PUT', body: JSON.stringify(body) }));
      toast({ tone: 'success', title: t('ssh.saved') });
    } catch (cause) {
      const marked = formFieldErrors(cause);
      if (Object.keys(marked).length > 0) setErrors(marked);
      setProblem(problemMessage(cause, t('ssh.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  async function makeToken() {
    setBusy(true);
    setStepUp(null);
    setProblem(null);
    try {
      const made = await api<SshServerTokenResponse>(`/api/admin/applications/${applicationId}/ssh/server-token`, { method: 'POST' });
      setToken(made.token);
      if (config) setConfig({ ...config, serverTokenCreatedAt: made.createdAt });
    } catch (cause) {
      const detail = stepUpDetail(cause);
      if (detail) setStepUp(detail);
      else setProblem(problemMessage(cause, t('ssh.server_token_failed')));
    } finally {
      setBusy(false);
    }
  }

  if (loadFailed) return <Panel title={t('ssh.title')}><Alert tone="danger">{t('ssh.load_failed')}</Alert></Panel>;
  if (config === undefined) return <Panel title={t('ssh.title')}><SkeletonRows rows={3} /></Panel>;

  const unscoped = [...lines(templates), ...lines(fixed)].some((p) => !p.endsWith(`@${slug}`) && !p.endsWith('@{application}'));

  return (
    <div className="space-y-4">
      <Panel
        title={t('ssh.title')}
        bodyClassName="p-4 space-y-4"
        actions={<Link to="/admin/applications/ssh-ca" className="text-sm font-medium text-primary underline">{t('ssh.ca_link')}</Link>}
      >
        {problem && <Alert tone="danger">{problem}</Alert>}
        {config === null && <Alert tone="info">{t('ssh.not_configured')}</Alert>}

        {config && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <Textarea
                  name="principalTemplates"
                  label={t('ssh.principal_templates')}
                  value={templates}
                  onChange={setTemplates}
                  error={errors.principalTemplates}
                  readOnly={!mayManage}
                  rows={3}
                  mono
                />
                <p className="text-xs text-muted">{t('ssh.principal_templates_help', { placeholders: PLACEHOLDERS })}</p>
              </div>
              <Textarea
                name="fixedPrincipals"
                label={t('ssh.fixed_principals')}
                value={fixed}
                onChange={setFixed}
                error={errors.fixedPrincipals}
                readOnly={!mayManage}
                rows={3}
                mono
              />
            </div>
            {unscoped && <Alert tone="warning">{t('ssh.scope_warning', { slug })}</Alert>}

            <Field
              name="maxLifetimeHours"
              label={t('ssh.max_lifetime')}
              value={hours}
              onChange={setHours}
              inputMode="decimal"
              error={errors.maxLifetimeMinutes}
              readOnly={!mayManage}
              className="max-w-xs"
            />

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-ink">{t('ssh.extensions')}</legend>
              <Check name="permitPty" checked={pty} onChange={setPty} disabled={!mayManage} label={t('ssh.permit_pty')} />
              <Check name="permitPortForwarding" checked={portForwarding} onChange={setPortForwarding} disabled={!mayManage} label={t('ssh.permit_port_forwarding')} />
              <Check name="permitAgentForwarding" checked={agentForwarding} onChange={setAgentForwarding} disabled={!mayManage} label={t('ssh.permit_agent_forwarding')} />
              <Check name="permitX11Forwarding" checked={x11Forwarding} onChange={setX11Forwarding} disabled={!mayManage} label={t('ssh.permit_x11_forwarding')} />
            </fieldset>

            <Textarea
              name="sourceAddresses"
              label={t('ssh.source_addresses')}
              value={addresses}
              onChange={setAddresses}
              error={errors.sourceAddresses}
              readOnly={!mayManage}
              rows={2}
              mono
              className="max-w-xl"
            />

            <Check
              name="requireFreshFactor"
              checked={freshFactor}
              onChange={setFreshFactor}
              disabled={!mayManage}
              label={t('ssh.require_fresh_factor')}
            />
          </>
        )}

        {mayManage && (
          <Button variant="primary" loading={busy} onClick={() => void save()}>
            {t('ssh.save')}
          </Button>
        )}
      </Panel>

      {config && (
        <Panel title={t('ssh.servers_title')} bodyClassName="p-4 space-y-4">
          {stepUp && <StepUpAlert detail={stepUp} />}
          <div className="space-y-1">
            <h3 className="text-sm font-medium text-ink">{t('ssh.sshd_config')}</h3>
            <pre className="overflow-x-auto rounded-md bg-surface-2 p-3 font-mono text-xs text-ink">{config.sshdConfig.join('\n')}</pre>
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-medium text-ink">{t('ssh.fetch')}</h3>
            <pre className="overflow-x-auto rounded-md bg-surface-2 p-3 font-mono text-xs text-ink">{fetchCommands(config)}</pre>
          </div>
          <div className="space-y-2">
            <h3 className="text-sm font-medium text-ink">{t('ssh.server_token')}</h3>
            <p className="text-sm text-muted">
              {config.serverTokenCreatedAt
                ? t('ssh.server_token_made', { date: format.dateTime(config.serverTokenCreatedAt) })
                : t('ssh.server_token_none')}
            </p>
            {token && (
              <>
                <Alert tone="warning">{t('ssh.server_token_once')}</Alert>
                <Identifier value={token} />
              </>
            )}
            {mayManage && (
              <Button variant="secondary" size="sm" loading={busy} onClick={() => void makeToken()}>
                {config.serverTokenCreatedAt ? t('ssh.server_token_replace') : t('ssh.server_token_create')}
              </Button>
            )}
          </div>
        </Panel>
      )}
    </div>
  );
}
