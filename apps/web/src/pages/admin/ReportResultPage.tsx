import { Link, useParams } from 'react-router-dom';
import { Alert, Panel, SkeletonRows, buttonClasses } from '@syntra/ui';
import { useApiResource } from '../../session/use-api-resource.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { PageHeader } from './PageHeader.js';
import { REPORT_TITLE, type ReportId } from './ReportsPage.js';

interface ResultResponse {
  export: {
    id: string;
    status: 'queued' | 'running' | 'ready' | 'failed' | 'revoked' | 'expired';
    requestedAt: string;
    expiresAt: string | null;
    rowCount: number | null;
    truncated: boolean;
    error: string | null;
  };
  report: ReportId;
  scheduleName: string | null;
  allowed: boolean;
}

/**
 * A scheduled report's stored result, where the delivery mail links. The
 * server checks the reader's access again on every open; the file itself
 * downloads through the export center, which checks once more.
 */
export function ReportResultPage() {
  const t = useConsoleT();
  const { format } = useLocale();
  const { id = '' } = useParams();
  const { data, error } = useApiResource<ResultResponse>(`/api/admin/reports/results/${id}`);
  const title = data ? t(REPORT_TITLE[data.report]) : t('reports.result_title');
  const result = data?.export;

  return (
    <>
      <PageHeader title={title} />
      {error && <Alert tone="danger">{error}</Alert>}
      {!data && !error && <SkeletonRows rows={3} />}
      {data && result && (
        <Panel>
          <div className="grid gap-3 p-4">
            {data.scheduleName && <p className="text-ink">{t('reports.result_schedule', { name: data.scheduleName })}</p>}
            <p className="text-sm text-muted">{t('reports.result_generated', { time: format.dateTime(result.requestedAt) })}</p>
            {!data.allowed && <Alert tone="danger">{t('reports.result_forbidden')}</Alert>}
            {data.allowed && result.status === 'ready' && (
              <>
                {result.rowCount !== null && <p>{t.plural('reports.result_rows', result.rowCount)}</p>}
                {result.truncated && <Alert tone="warning">{t('reports.result_truncated')}</Alert>}
                {result.expiresAt && (
                  <p className="text-sm text-muted">{t('reports.result_expires', { time: format.dateTime(result.expiresAt) })}</p>
                )}
                <div>
                  <a className={buttonClasses('primary')} href={`/api/admin/exports/${result.id}/download`} download>
                    {t('reports.download')}
                  </a>
                </div>
              </>
            )}
            {data.allowed && (result.status === 'queued' || result.status === 'running') && (
              <Alert tone="info">{t('reports.result_pending')}</Alert>
            )}
            {data.allowed && result.status === 'expired' && (
              <Alert tone="warning">
                {t('reports.result_expired', { time: result.expiresAt ? format.dateTime(result.expiresAt) : '—' })}
              </Alert>
            )}
            {data.allowed && result.status === 'revoked' && <Alert tone="warning">{t('reports.result_revoked')}</Alert>}
            {data.allowed && result.status === 'failed' && (
              <Alert tone="danger">{t('reports.result_failed', { error: result.error ?? '—' })}</Alert>
            )}
            <div>
              <Link to="/admin/reports" className="link">
                {t('reports.result_open_reports')}
              </Link>
            </div>
          </div>
        </Panel>
      )}
    </>
  );
}
