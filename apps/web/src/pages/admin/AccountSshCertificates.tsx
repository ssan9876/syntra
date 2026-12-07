import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Empty, Panel, SkeletonRows, StateBadge, useToast } from '@syntra/ui';
import type { SshCertificateListResponse, SshCertificateView } from '@syntra/contracts';
import { api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useConsoleT, type ConsoleKey } from '../../i18n/console/index.js';

const REASONS: Record<NonNullable<SshCertificateView['revokedReason']>, ConsoleKey> = {
  revoked: 'ssh_certs.reason_revoked',
  user_inactive: 'ssh_certs.reason_user_inactive',
  access_ended: 'ssh_certs.reason_access_ended',
  login_deleted: 'ssh_certs.reason_login_deleted',
};

/**
 * An account's unexpired SSH certificates with **Revoke**. A revoked one stays
 * listed until it expires.
 */
export function AccountSshCertificates({ userId }: { userId: string }) {
  const t = useConsoleT();
  const { format } = useLocale();
  const can = useCan();
  const toast = useToast();
  const [certificates, setCertificates] = useState<SshCertificateView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const base = `/api/admin/users/${userId}/ssh-certificates`;

  const load = useCallback(() => {
    api<SshCertificateListResponse>(base).then(
      (listing) => {
        setCertificates(listing.certificates ?? []);
        setFailed(false);
      },
      () => setFailed(true),
    );
  }, [base]);

  useEffect(load, [load]);

  async function revoke(certificate: SshCertificateView) {
    setBusy(certificate.id);
    try {
      await api(`${base}/${certificate.id}`, { method: 'DELETE' });
      toast({ tone: 'success', title: t('ssh_certs.revoked_toast', { serial: certificate.serial }) });
      load();
    } catch (cause) {
      toast({ tone: 'danger', title: problemMessage(cause, t('ssh_certs.not_revoked', { serial: certificate.serial })) });
    } finally {
      setBusy(null);
    }
  }

  if (failed) return <Panel title={t('ssh_certs.title')}><Alert tone="danger">{t('ssh_certs.load_failed')}</Alert></Panel>;
  if (certificates === null) return <Panel title={t('ssh_certs.title')}><SkeletonRows rows={2} /></Panel>;

  return (
    <Panel title={t('ssh_certs.title')}>
      {certificates.length === 0 ? (
        <Empty title={t('ssh_certs.empty')} />
      ) : (
        <ul className="divide-y divide-border-subtle">
          {certificates.map((certificate) => (
            <li key={certificate.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="font-medium text-ink">{certificate.applicationName}</p>
                <p className="text-sm text-muted">
                  {t('ssh_certs.detail', {
                    serial: certificate.serial,
                    principals: certificate.principals.join(', '),
                    date: format.dateTime(certificate.validBefore),
                  })}
                </p>
                <p className="break-all font-mono text-xs text-muted">{certificate.publicKeyFingerprint}</p>
              </div>
              {certificate.revokedAt ? (
                <StateBadge state="inactive">{t(REASONS[certificate.revokedReason ?? 'revoked'])}</StateBadge>
              ) : (
                can('access.manage') && (
                  <Button
                    size="sm"
                    variant="danger-quiet"
                    loading={busy === certificate.id}
                    onClick={() => void revoke(certificate)}
                  >
                    {t('ssh_certs.revoke')}
                  </Button>
                )
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
