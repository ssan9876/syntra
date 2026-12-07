import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Empty, Identifier, Panel, Select, SkeletonRows, StateBadge, Textarea, useToast } from '@syntra/ui';
import type { PortalSshResponse, SshCertificateIssued, SshCertificateView } from '@syntra/contracts';
import { AppShell } from '../components/AppShell.js';
import { ApiError, api, problemMessage } from '../session/api.js';
import { routeFor, storeChallenge } from '../mfa/challenge-store.js';
import { useLocale, useT } from '../i18n/LocaleProvider.js';

type IssueResponse =
  | ({ status: 'issued' } & SshCertificateIssued)
  | { status: 'challenge'; attemptToken: string; expiresAt: string; acceptableFactors: string[] }
  | { status: 'enrol'; attemptToken: string; expiresAt: string; enrollableFactors: string[] };

/** Kept across a step-up so the person does not paste the key twice. It is the public half. */
const KEY_DRAFT = 'syntra.ssh.publicKey';

/** Where `ssh` looks for the certificate of a key with the default file name. */
export function certificateFile(keyType: string): string {
  const base = keyType.startsWith('sk-ssh-ed25519')
    ? 'id_ed25519_sk'
    : keyType.startsWith('sk-ecdsa')
      ? 'id_ecdsa_sk'
      : keyType.startsWith('ecdsa')
        ? 'id_ecdsa'
        : keyType === 'ssh-rsa'
          ? 'id_rsa'
          : 'id_ed25519';
  return `~/.ssh/${base}-cert.pub`;
}

/** The portal's SSH page: paste a public key, get a short-lived certificate. */
export function SshCertificates() {
  const t = useT();
  const { format } = useLocale();
  const toast = useToast();
  const [data, setData] = useState<PortalSshResponse | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [applicationId, setApplicationId] = useState('');
  const [publicKey, setPublicKey] = useState(() => sessionStorage.getItem(KEY_DRAFT) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | undefined>(undefined);
  const [stepUp, setStepUp] = useState<string | null>(null);
  const [issued, setIssued] = useState<SshCertificateIssued | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api<PortalSshResponse>('/api/portal/ssh');
      setData(result);
      setLoadFailed(false);
      setApplicationId((current) => {
        if (current && result.applications.some((a) => a.id === current)) return current;
        const wanted = new URLSearchParams(window.location.search).get('application');
        return result.applications.find((a) => a.id === wanted)?.id ?? result.applications[0]?.id ?? '';
      });
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const application = data?.applications.find((a) => a.id === applicationId) ?? null;
  const names = useMemo(() => new Map((data?.applications ?? []).map((a) => [a.id, a.name])), [data]);

  async function issue() {
    if (!application) return;
    setBusy(true);
    setError(null);
    setKeyError(undefined);
    setStepUp(null);
    try {
      const result = await api<IssueResponse>('/api/portal/ssh/certificates', {
        method: 'POST',
        body: JSON.stringify({ applicationId: application.id, publicKey: publicKey.trim() }),
      });
      if (result.status === 'issued') {
        const { status: _status, ...certificate } = result;
        setIssued(certificate);
        sessionStorage.removeItem(KEY_DRAFT);
        await load();
        return;
      }
      const kind = result.status === 'enrol' ? 'enrol' : 'verify';
      sessionStorage.setItem(KEY_DRAFT, publicKey);
      storeChallenge({
        kind,
        attemptToken: result.attemptToken,
        expiresAt: result.expiresAt,
        factors: result.status === 'enrol' ? result.enrollableFactors : result.acceptableFactors,
        returnTo: `/ssh?application=${application.id}`,
      });
      window.location.assign(routeFor(kind));
    } catch (cause) {
      if (cause instanceof ApiError && cause.kind === 'step-up-required') {
        sessionStorage.setItem(KEY_DRAFT, publicKey);
        setStepUp(t('ssh_portal.step_up', { app: application.name }));
      } else if (cause instanceof ApiError && cause.problem.errors?.some((e) => e.path === 'publicKey')) {
        setKeyError(problemMessage(cause, t('ssh_portal.not_issued')));
      } else {
        setError(problemMessage(cause, t('ssh_portal.not_issued')));
      }
    } finally {
      setBusy(false);
    }
  }

  async function revoke(certificate: SshCertificateView) {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/portal/ssh/certificates/${certificate.id}`, { method: 'DELETE' });
      toast({ tone: 'success', title: t('ssh_portal.revoked_toast', { serial: certificate.serial }) });
      await load();
    } catch {
      setError(t('ssh_portal.not_revoked', { serial: certificate.serial }));
    } finally {
      setBusy(false);
    }
  }

  const stepUpHref = `/login?step_up=1&next=${encodeURIComponent(`/ssh?application=${applicationId}`)}`;

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-3xl space-y-6 px-6 py-10">
        <header>
          <h1 className="text-xl font-semibold text-ink">{t('ssh_portal.title')}</h1>
        </header>

        {loadFailed && <Alert tone="danger">{t('ssh_portal.load_failed')}</Alert>}
        {error && <Alert tone="danger">{error}</Alert>}
        {stepUp && (
          <Alert tone="warning">
            <span>{stepUp}</span>
            <a href={stepUpHref} className="ml-2 font-medium underline">
              {t('ssh_portal.sign_in_again')}
            </a>
          </Alert>
        )}
        {!data && !loadFailed && <SkeletonRows rows={3} />}

        {data && data.applications.length === 0 && <Empty title={t('ssh_portal.no_apps')} />}

        {issued && (
          <Panel title={t('ssh_portal.issued_title', { app: issued.applicationName })} bodyClassName="p-4 space-y-3">
            <p className="text-sm text-ink">
              {issued.limitedByAccessEnd
                ? t('ssh_portal.limited', { date: format.dateTime(issued.validBefore) })
                : t('ssh_portal.valid_until', { date: format.dateTime(issued.validBefore) })}
            </p>
            <Identifier value={issued.certificate} truncate />
            <p className="text-sm text-muted">{t('ssh_portal.save_as', { file: certificateFile(issued.publicKeyType) })}</p>
            <pre className="overflow-x-auto rounded-md bg-surface-2 p-3 font-mono text-xs text-ink">
              {`ssh ${issued.login}@<server>`}
            </pre>
            <Button variant="secondary" size="sm" onClick={() => setIssued(null)}>
              {t('ssh_portal.done')}
            </Button>
          </Panel>
        )}

        {data && application && !issued && (
          <Panel title={t('ssh_portal.get')} bodyClassName="p-4 space-y-4">
            {data.applications.length > 1 && (
              <Select
                name="application"
                label={t('ssh_portal.application')}
                value={applicationId}
                onChange={setApplicationId}
                options={data.applications.map((a) => ({ value: a.id, label: a.name }))}
              />
            )}
            <p className="text-sm text-muted">
              {t('ssh_portal.max', {
                hours: Math.round((application.maxLifetimeMinutes / 60) * 100) / 100,
                principals: application.principals.join(', '),
              })}
            </p>
            <div className="space-y-1">
              <Textarea
                name="publicKey"
                label={t('ssh_portal.public_key')}
                value={publicKey}
                onChange={setPublicKey}
                error={keyError}
                rows={3}
                mono
                spellCheck={false}
                autoComplete="off"
              />
              <p className="text-xs text-muted">{t('ssh_portal.public_key_help')}</p>
            </div>
            <Button variant="primary" loading={busy} disabled={!publicKey.trim()} onClick={() => void issue()}>
              {t('ssh_portal.get')}
            </Button>
          </Panel>
        )}

        {data && data.applications.length > 0 && (
          <Panel title={t('ssh_portal.yours')}>
            {data.certificates.length === 0 ? (
              <Empty title={t('ssh_portal.empty')} />
            ) : (
              <ul className="divide-y divide-border-subtle">
                {data.certificates.map((certificate) => (
                  <li key={certificate.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <p className="text-sm text-ink">
                        {t('ssh_portal.detail', {
                          app: names.get(certificate.applicationId) ?? certificate.applicationName,
                          serial: certificate.serial,
                          date: format.dateTime(certificate.validBefore),
                        })}
                      </p>
                      <p className="break-all font-mono text-xs text-muted">{certificate.publicKeyFingerprint}</p>
                    </div>
                    {certificate.revokedAt ? (
                      <StateBadge state="inactive">{t('ssh_portal.revoked')}</StateBadge>
                    ) : (
                      <Button size="sm" variant="danger-quiet" disabled={busy} onClick={() => void revoke(certificate)}>
                        {t('ssh_portal.revoke')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        )}
      </div>
    </AppShell>
  );
}
