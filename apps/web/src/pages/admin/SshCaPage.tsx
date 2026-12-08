import { useState } from 'react';
import { Alert, Button, Empty, Field, Identifier, Panel, SkeletonRows, StateBadge, useToast } from '@syntra/ui';
import type { SshCaResponse } from '@syntra/contracts';
import { api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { PageHeader } from './PageHeader.js';
import { StepUpAlert, stepUpDetail } from './StepUpAlert.js';

/**
 * The tenant's SSH user CA: the public keys servers trust, the `sshd_config`
 * lines, and **Rotate**. The private key never leaves the server.
 */
export function SshCaPage() {
  const t = useConsoleT();
  const { format } = useLocale();
  const can = useCan();
  const toast = useToast();
  const { data, error, reload } = useApiResource<SshCaResponse>('/api/admin/ssh/ca');
  const [busy, setBusy] = useState(false);
  const [overlap, setOverlap] = useState('7');
  const [problem, setProblem] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState<string | null>(null);

  async function run(path: string, body: unknown, done: string, failed: string) {
    setBusy(true);
    setProblem(null);
    setStepUp(null);
    try {
      await api(path, { method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      toast({ tone: 'success', title: done });
      reload();
    } catch (cause) {
      const detail = stepUpDetail(cause);
      if (detail) setStepUp(detail);
      else setProblem(problemMessage(cause, failed));
    } finally {
      setBusy(false);
    }
  }

  const keys = data?.keys ?? [];

  return (
    <div>
      <PageHeader title={t('ssh_ca.title')} />
      {error && <Alert tone="danger">{t('ssh_ca.load_failed')}</Alert>}
      {problem && <Alert tone="danger">{problem}</Alert>}
      {stepUp && <StepUpAlert detail={stepUp} />}
      {!data && !error && <SkeletonRows rows={3} />}

      {data && keys.length === 0 && (
        <Panel title={t('ssh_ca.keys')} bodyClassName="p-4 space-y-4">
          <Empty title={t('ssh_ca.none')} />
          {can('access.manage') && (
            <Button
              variant="primary"
              loading={busy}
              onClick={() => void run('/api/admin/ssh/ca', undefined, t('ssh_ca.created'), t('ssh_ca.not_created'))}
            >
              {t('ssh_ca.create')}
            </Button>
          )}
        </Panel>
      )}

      {data && keys.length > 0 && (
        <div className="space-y-4">
          <Panel title={t('ssh_ca.keys')} bodyClassName="p-4 space-y-4">
            <ul className="divide-y divide-border-subtle">
              {keys.map((key) => (
                <li key={key.kid} className="space-y-1 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <StateBadge state={key.status === 'active' ? 'healthy' : 'pending'}>
                      {key.status === 'active'
                        ? t('ssh_ca.active')
                        : t('ssh_ca.outgoing', { date: format.dateTime(key.trustedUntil ?? key.createdAt) })}
                    </StateBadge>
                    <span className="text-sm text-muted">{t('ssh_ca.created_on', { date: format.date(key.createdAt) })}</span>
                  </div>
                  <Identifier value={key.kid} />
                </li>
              ))}
            </ul>
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-ink">{t('ssh_ca.file')}</h3>
              <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-surface-2 p-3 font-mono text-xs text-ink">
                {data.trustedUserCaKeys}
              </pre>
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-ink">{t('ssh.sshd_config')}</h3>
              <pre className="overflow-x-auto rounded-md bg-surface-2 p-3 font-mono text-xs text-ink">{data.sshdConfig.join('\n')}</pre>
            </div>
          </Panel>

          {can('tenant.manage') && (
            <Panel title={t('ssh_ca.rotate')} bodyClassName="p-4 space-y-4">
              <Field
                name="overlapDays"
                label={t('ssh_ca.overlap_days')}
                value={overlap}
                onChange={setOverlap}
                inputMode="numeric"
                className="max-w-xs"
              />
              <Button
                variant="secondary"
                loading={busy}
                onClick={() =>
                  void run('/api/admin/ssh/ca/rotate', { overlapDays: Number(overlap) }, t('ssh_ca.rotated'), t('ssh_ca.not_rotated'))
                }
              >
                {t('ssh_ca.rotate')}
              </Button>
            </Panel>
          )}
        </div>
      )}
    </div>
  );
}
