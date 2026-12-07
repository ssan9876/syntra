import { useMemo, useState } from 'react';
import {
  Alert,
  AsyncCombobox,
  Button,
  Check,
  Dialog,
  Empty,
  Field,
  Pager,
  Panel,
  Select,
  SkeletonRows,
  StateBadge,
  Table,
  buttonClasses,
  useToast,
  type ComboOption,
  type Format,
  type State,
} from '@syntra/ui';
import { Tabs } from '../../components/Tabs.js';
import { api, problemMessage } from '../../session/api.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { usePoll } from '../../session/use-poll.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useConsoleT, type ConsoleKey, type ConsoleT } from '../../i18n/console/index.js';
import { PageHeader } from './PageHeader.js';

/**
 * Built-in reports: run one now and page through it, take it away as CSV, or
 * have it mailed on a schedule.
 *
 * The server decides who may read and copy each report; the catalogue says
 * so per report, and this page only offers what it says.
 */

export type ReportId =
  | 'access_holders'
  | 'leavers_with_accounts'
  | 'orphan_accounts'
  | 'review_completion'
  | 'privileged_holders'
  | 'sign_in_failures';

export interface ReportColumn {
  key: string;
  type: 'text' | 'number' | 'datetime' | 'boolean';
}

interface CatalogEntry {
  id: ReportId;
  family: 'govern' | 'audit';
  source: 'snapshot' | 'live';
  columns: ReportColumn[];
  readable: boolean;
  copyable: boolean;
}

interface Catalog {
  reports: CatalogEntry[];
  timeZone: string;
  rowLimit: number;
  scheduleLimit: number;
  manageTimeZone: boolean;
}

type Cell = string | number | boolean | null;

export interface ReportRun {
  report: ReportId;
  columns: ReportColumn[];
  rows: Record<string, Cell>[];
  truncated: boolean;
  rowLimit: number;
  asOf: string;
  snapshotId: string | null;
  withheldForScope: number;
}

interface Option {
  id: string;
  label: string;
}

type Params = Record<string, string>;

export const REPORT_TITLE: Record<ReportId, ConsoleKey> = {
  access_holders: 'reports.title_access_holders',
  leavers_with_accounts: 'reports.title_leavers_with_accounts',
  orphan_accounts: 'reports.title_orphan_accounts',
  review_completion: 'reports.title_review_completion',
  privileged_holders: 'reports.title_privileged_holders',
  sign_in_failures: 'reports.title_sign_in_failures',
};

const COLUMN: Record<string, ConsoleKey> = {
  account: 'reports.column_account',
  account_kind: 'reports.column_account_kind',
  assigned: 'reports.column_assigned',
  bucket: 'reports.column_bucket',
  campaign: 'reports.column_campaign',
  contract_ended_at: 'reports.column_contract_ended_at',
  decided_by_reviewer: 'reports.column_decided_by_reviewer',
  due_at: 'reports.column_due_at',
  event: 'reports.column_event',
  granted_through: 'reports.column_granted_through',
  last_certified_at: 'reports.column_last_certified_at',
  last_certified_by: 'reports.column_last_certified_by',
  last_decision_at: 'reports.column_last_decision_at',
  locked_until: 'reports.column_locked_until',
  observed_at: 'reports.column_observed_at',
  occurred_at: 'reports.column_occurred_at',
  pending: 'reports.column_pending',
  percent_complete: 'reports.column_percent_complete',
  person: 'reports.column_person',
  proposed_owners: 'reports.column_proposed_owners',
  reason: 'reports.column_reason',
  resource: 'reports.column_resource',
  resource_kind: 'reports.column_resource_kind',
  reviewer: 'reports.column_reviewer',
  source_ip: 'reports.column_source_ip',
  state: 'reports.column_state',
  system: 'reports.column_system',
};

const PAGE_SIZE = 50;
const POLL_MS = 3000;

/** The parameters a report starts with: none chosen, the default window. */
function defaultParams(report: ReportId): Params {
  return report === 'sign_in_failures' ? { days: '7' } : {};
}

/** The request body's `params`: empty choices left out, numbers as numbers. */
export function toRequestParams(report: ReportId, params: Params): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === '') continue;
    out[key] = key === 'days' ? Number(value) : value;
  }
  if (report === 'access_holders' && out.systemId === undefined) delete out.resourceId;
  return out;
}

/** Whether every parameter the report cannot run without is chosen. */
function complete(report: ReportId, params: Params): boolean {
  if (report === 'access_holders') return (params.systemId ?? '') !== '';
  if (report === 'sign_in_failures') {
    const days = Number(params.days);
    return Number.isInteger(days) && days >= 1 && days <= 90;
  }
  return true;
}

function useOptions(path: string | null): Option[] {
  const { data } = useApiResource<{ options: Option[] }>(path);
  return data?.options ?? [];
}

/** The inputs of one report, for running it now or for a schedule. */
export function ReportParams({
  report,
  params,
  onChange,
}: {
  report: ReportId;
  params: Params;
  onChange(params: Params): void;
}) {
  const t = useConsoleT();
  const needsSystems = report === 'access_holders' || report === 'orphan_accounts' || report === 'privileged_holders';
  const systems = useOptions(needsSystems ? '/api/admin/reports/options?kind=systems' : null);
  const systemId = params.systemId ?? '';
  const resources = useOptions(
    report === 'access_holders' && systemId !== ''
      ? `/api/admin/reports/options?kind=resources&systemId=${encodeURIComponent(systemId)}`
      : null,
  );
  const campaigns = useOptions(report === 'review_completion' ? '/api/admin/reports/options?kind=campaigns' : null);
  const set = (key: string, value: string) => onChange({ ...params, [key]: value });
  const options = (list: Option[], empty: string) => [
    { value: '', label: empty },
    ...list.map((o) => ({ value: o.id, label: o.label })),
  ];

  if (report === 'access_holders') {
    return (
      <>
        <Select
          label={t('reports.field_system')}
          value={systemId}
          onChange={(value) => onChange({ ...params, systemId: value, resourceId: '' })}
          options={options(systems, t('reports.choose'))}
        />
        <Select
          label={t('reports.field_resource')}
          value={params.resourceId ?? ''}
          onChange={(value) => set('resourceId', value)}
          options={options(resources, t('reports.any_resource'))}
          disabled={systemId === ''}
        />
      </>
    );
  }
  if (report === 'orphan_accounts' || report === 'privileged_holders') {
    return (
      <Select
        label={t('reports.field_system')}
        value={systemId}
        onChange={(value) => set('systemId', value)}
        options={options(systems, t('reports.all_systems'))}
      />
    );
  }
  if (report === 'review_completion') {
    return (
      <Select
        label={t('reports.field_campaign')}
        value={params.campaignId ?? ''}
        onChange={(value) => set('campaignId', value)}
        options={options(campaigns, t('reports.open_campaigns'))}
      />
    );
  }
  if (report === 'sign_in_failures') {
    return (
      <Field
        label={t('reports.field_days')}
        type="number"
        min={1}
        max={90}
        value={params.days ?? '7'}
        onChange={(value) => set('days', value)}
      />
    );
  }
  return null;
}

function cellText(column: ReportColumn, value: Cell, t: ConsoleT, format: Format): string {
  if (value === null || value === '') return '—';
  if (column.type === 'datetime' && typeof value === 'string') return format.dateTime(value);
  if (column.type === 'number' && typeof value === 'number') return format.number(value);
  if (column.type === 'boolean') return value === true ? t('reports.cell_yes') : t('reports.cell_no');
  return String(value);
}

export function columnLabel(t: ConsoleT, key: string): string {
  const known = COLUMN[key];
  return known ? t(known) : key;
}

/** A run's rows, a page at a time. */
export function ReportTable({ run }: { run: ReportRun }) {
  const t = useConsoleT();
  const { format } = useLocale();
  const [page, setPage] = useState(1);
  const rows = run.rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const title = t(REPORT_TITLE[run.report]);
  return (
    <>
      {run.truncated && (
        <div className="mb-4">
          <Alert tone="warning">{t('reports.truncated', { limit: format.number(run.rowLimit) })}</Alert>
        </div>
      )}
      <p className="mb-2 text-sm text-muted">
        {t('reports.as_of', { time: format.dateTime(run.asOf) })}
        {run.withheldForScope > 0 && <> · {t.plural('reports.withheld', run.withheldForScope)}</>}
      </p>
      <Panel>
        {run.rows.length === 0 ? (
          <Empty title={t('reports.empty')} />
        ) : (
          <Table stickyHeader tight label={title}>
            <thead>
              <tr>
                {run.columns.map((column) => (
                  <th scope="col" key={column.key}>
                    {columnLabel(t, column.key)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={(page - 1) * PAGE_SIZE + index}>
                  {run.columns.map((column) => (
                    <td
                      key={column.key}
                      className={column.type === 'number' ? 'tabular-nums' : column.type === 'datetime' ? 'whitespace-nowrap' : ''}
                    >
                      {cellText(column, row[column.key] ?? null, t, format)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
      <Pager page={page} pageSize={PAGE_SIZE} total={run.rows.length} onPage={setPage} />
    </>
  );
}

interface ExportStatus {
  id: string;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'revoked' | 'expired';
  error: string | null;
}

/** "Download CSV": queue a `report` export, follow it until it is ready. */
function DownloadCsv({ report, params }: { report: ReportId; params: Params }) {
  const t = useConsoleT();
  const [pending, setPending] = useState<ExportStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const generating = pending !== null && (pending.status === 'queued' || pending.status === 'running');

  usePoll(
    async (init) => {
      if (pending === null) return;
      const res = await api<{ export: ExportStatus }>(`/api/admin/exports/${pending.id}`, init);
      setPending(res.export);
    },
    POLL_MS,
    [pending?.id],
    generating,
    { immediate: false },
  );

  async function request() {
    setBusy(true);
    setProblem(null);
    try {
      const res = await api<{ export: ExportStatus }>('/api/admin/reports/download', {
        method: 'POST',
        body: JSON.stringify({ report, params: toRequestParams(report, params) }),
      });
      setPending(res.export);
    } catch (cause) {
      setProblem(problemMessage(cause, t('reports.download_failed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      {pending?.status === 'ready' ? (
        // A plain link: the browser streams the file and the cookie authorises it.
        <a className={buttonClasses('secondary')} href={`/api/admin/exports/${pending.id}/download`} download>
          {t('reports.download_save')}
        </a>
      ) : (
        <Button variant="secondary" loading={busy || generating} onClick={() => void request()}>
          {generating ? t('reports.download_preparing') : t('reports.download')}
        </Button>
      )}
      <span role="status" aria-live="polite" className="text-sm">
        {pending?.status === 'failed' && <span className="text-danger">{pending.error ?? t('reports.download_failed')}</span>}
        {problem && <span className="text-danger">{problem}</span>}
      </span>
    </div>
  );
}

function RunTab({ catalog }: { catalog: Catalog }) {
  const t = useConsoleT();
  const readable = catalog.reports.filter((r) => r.readable);
  const [report, setReport] = useState<ReportId | null>(readable[0]?.id ?? null);
  const [params, setParams] = useState<Params>(report === null ? {} : defaultParams(report));
  const [run, setRun] = useState<ReportRun | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (report === null) return <Empty title={t('reports.none_readable')} />;
  const entry = readable.find((r) => r.id === report);

  async function execute() {
    if (report === null) return;
    setBusy(true);
    setProblem(null);
    try {
      setRun(
        await api<ReportRun>('/api/admin/reports/run', {
          method: 'POST',
          body: JSON.stringify({ report, params: toRequestParams(report, params) }),
        }),
      );
    } catch (cause) {
      setRun(null);
      setProblem(problemMessage(cause, t('reports.run_failed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Panel>
        <div className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
          <Select
            label={t('reports.field_report')}
            value={report}
            onChange={(value) => {
              const next = value as ReportId;
              setReport(next);
              setParams(defaultParams(next));
              setRun(null);
              setProblem(null);
            }}
            options={readable.map((r) => ({ value: r.id, label: t(REPORT_TITLE[r.id]) }))}
          />
          <ReportParams key={report} report={report} params={params} onChange={setParams} />
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-line p-4">
          <Button loading={busy} disabled={!complete(report, params)} onClick={() => void execute()}>
            {t('reports.run')}
          </Button>
          {entry?.copyable && complete(report, params) && (
            <DownloadCsv key={`${report}:${JSON.stringify(params)}`} report={report} params={params} />
          )}
        </div>
      </Panel>
      {problem && (
        <div className="mt-4">
          <Alert tone="danger">{problem}</Alert>
        </div>
      )}
      {run && (
        <div className="mt-6">
          <ReportTable key={run.asOf} run={run} />
        </div>
      )}
    </>
  );
}

// ---- schedules ---------------------------------------------------------------

interface Recipient {
  userId: string;
  login: string | null;
  displayName: string | null;
  stoppedAt: string | null;
  stoppedReason: string | null;
}

export interface Schedule {
  id: string;
  name: string;
  report: ReportId;
  params: Record<string, unknown>;
  cadence: 'daily' | 'weekly' | 'monthly';
  time: string;
  weekday: number | null;
  monthDay: number | null;
  enabled: boolean;
  owner: { userId: string; login: string | null; displayName: string | null };
  nextRunAt: string;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  lastRunError: string | null;
  suspendedAt: string | null;
  suspendedReason: string | null;
  recipients: Recipient[];
}

const RUN_STATE: Record<string, State> = {
  delivered: 'healthy',
  partial: 'attention',
  failed: 'blocked',
  no_recipients: 'attention',
};

const RUN_LABEL: Record<string, ConsoleKey> = {
  delivered: 'reports.status_delivered',
  partial: 'reports.status_partial',
  failed: 'reports.status_failed',
  no_recipients: 'reports.status_no_recipients',
};

const person = (p: { login: string | null; displayName: string | null; userId: string }) =>
  p.displayName && p.login ? `${p.displayName} (${p.login})` : (p.login ?? p.userId);

/** Monday is 1, as the API counts. 1 January 2024 was a Monday. */
function weekdayName(format: Format, weekday: number): string {
  return format.day(new Date(Date.UTC(2024, 0, weekday)), { weekday: 'long' });
}

export function describeWhen(t: ConsoleT, format: Format, s: Pick<Schedule, 'cadence' | 'time' | 'weekday' | 'monthDay'>): string {
  if (s.cadence === 'weekly') return t('reports.when_weekly', { weekday: weekdayName(format, s.weekday ?? 1), time: s.time });
  if (s.cadence === 'monthly') return t('reports.when_monthly', { day: String(s.monthDay ?? 1), time: s.time });
  return t('reports.when_daily', { time: s.time });
}

interface Draft {
  id: string | null;
  name: string;
  report: ReportId;
  params: Params;
  cadence: 'daily' | 'weekly' | 'monthly';
  time: string;
  weekday: string;
  monthDay: string;
  enabled: boolean;
  recipients: ComboOption[];
}

function draftOf(schedule: Schedule): Draft {
  return {
    id: schedule.id,
    name: schedule.name,
    report: schedule.report,
    params: Object.fromEntries(Object.entries(schedule.params).map(([k, v]) => [k, String(v)])),
    cadence: schedule.cadence,
    time: schedule.time,
    weekday: String(schedule.weekday ?? 1),
    monthDay: String(schedule.monthDay ?? 1),
    enabled: schedule.enabled,
    recipients: schedule.recipients.map((r) => ({ value: r.userId, label: person(r) })),
  };
}

function ScheduleDialog({
  draft,
  copyable,
  onClose,
  onSaved,
}: {
  draft: Draft;
  copyable: CatalogEntry[];
  onClose(): void;
  onSaved(): void;
}) {
  const t = useConsoleT();
  const { format } = useLocale();
  const [value, setValue] = useState<Draft>(draft);
  const [picked, setPicked] = useState<ComboOption | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Draft>(key: K, v: Draft[K]) => setValue((d) => ({ ...d, [key]: v }));
  const ready =
    value.name.trim() !== '' && value.recipients.length > 0 && /^\d{2}:\d{2}$/.test(value.time) && complete(value.report, value.params);

  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      await api(value.id === null ? '/api/admin/reports/schedules' : `/api/admin/reports/schedules/${value.id}`, {
        method: value.id === null ? 'POST' : 'PUT',
        body: JSON.stringify({
          name: value.name.trim(),
          report: value.report,
          params: toRequestParams(value.report, value.params),
          cadence: value.cadence,
          time: value.time,
          weekday: value.cadence === 'weekly' ? Number(value.weekday) : null,
          monthDay: value.cadence === 'monthly' ? Number(value.monthDay) : null,
          enabled: value.enabled,
          recipientUserIds: value.recipients.map((r) => r.value),
        }),
      });
      onSaved();
    } catch (cause) {
      setProblem(problemMessage(cause, t('reports.save_failed')));
    } finally {
      setBusy(false);
    }
  }

  async function loadAccounts(query: string, signal: AbortSignal): Promise<ComboOption[]> {
    const res = await api<{ options: Option[] }>(
      `/api/admin/reports/options?kind=accounts&q=${encodeURIComponent(query)}`,
      { signal },
    );
    return res.options
      .filter((o) => !value.recipients.some((r) => r.value === o.id))
      .map((o) => ({ value: o.id, label: o.label }));
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={value.id === null ? t('reports.schedule_new') : t('reports.schedule_edit')}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('reports.cancel')}
          </Button>
          <Button loading={busy} disabled={!ready} onClick={() => void save()}>
            {t('reports.save')}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {problem && <Alert tone="danger">{problem}</Alert>}
        <Field label={t('reports.field_name')} value={value.name} maxLength={100} onChange={(v) => set('name', v)} />
        <Select
          label={t('reports.field_report')}
          value={value.report}
          onChange={(v) => setValue((d) => ({ ...d, report: v as ReportId, params: defaultParams(v as ReportId) }))}
          options={copyable.map((r) => ({ value: r.id, label: t(REPORT_TITLE[r.id]) }))}
        />
        <ReportParams key={value.report} report={value.report} params={value.params} onChange={(p) => set('params', p)} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Select
            label={t('reports.field_cadence')}
            value={value.cadence}
            onChange={(v) => set('cadence', v as Draft['cadence'])}
            options={[
              { value: 'daily', label: t('reports.cadence_daily') },
              { value: 'weekly', label: t('reports.cadence_weekly') },
              { value: 'monthly', label: t('reports.cadence_monthly') },
            ]}
          />
          <Field label={t('reports.field_time')} type="time" value={value.time} onChange={(v) => set('time', v)} />
          {value.cadence === 'weekly' && (
            <Select
              label={t('reports.field_weekday')}
              value={value.weekday}
              onChange={(v) => set('weekday', v)}
              options={[1, 2, 3, 4, 5, 6, 7].map((d) => ({ value: String(d), label: weekdayName(format, d) }))}
            />
          )}
          {value.cadence === 'monthly' && (
            <Select
              label={t('reports.field_month_day')}
              value={value.monthDay}
              onChange={(v) => set('monthDay', v)}
              options={Array.from({ length: 28 }, (_, i) => ({ value: String(i + 1), label: format.number(i + 1) }))}
            />
          )}
        </div>
        <AsyncCombobox
          label={t('reports.field_recipients')}
          value={picked}
          load={loadAccounts}
          onChange={(option) => {
            if (option !== null && !value.recipients.some((r) => r.value === option.value)) {
              set('recipients', [...value.recipients, option]);
            }
            setPicked(null);
          }}
        />
        {value.recipients.length > 0 && (
          <ul className="grid gap-1" aria-label={t('reports.field_recipients')}>
            {value.recipients.map((r) => (
              <li key={r.value} className="flex items-center justify-between gap-2 text-sm">
                <span>{r.label}</span>
                <Button
                  size="sm"
                  variant="danger-quiet"
                  aria-label={t('reports.recipient_remove', { name: r.label })}
                  onClick={() => set('recipients', value.recipients.filter((x) => x.value !== r.value))}
                >
                  {t('reports.remove')}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Check label={t('reports.field_enabled')} checked={value.enabled} onChange={(v) => set('enabled', v)} />
      </div>
    </Dialog>
  );
}

function TimeZone({ catalog, onSaved }: { catalog: Catalog; onSaved(): void }) {
  const t = useConsoleT();
  const toast = useToast();
  const [zone, setZone] = useState(catalog.timeZone);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!catalog.manageTimeZone) {
    return <p className="mb-4 text-sm text-muted">{t('reports.time_zone_value', { zone: catalog.timeZone })}</p>;
  }
  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      await api('/api/admin/reports/settings', { method: 'PUT', body: JSON.stringify({ timeZone: zone.trim() }) });
      toast({ title: t('reports.time_zone_saved') });
      onSaved();
    } catch (cause) {
      setProblem(problemMessage(cause, t('reports.save_failed')));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mb-4 flex flex-wrap items-end gap-3">
      <Field label={t('reports.time_zone')} value={zone} onChange={setZone} error={problem ?? undefined} />
      <Button variant="secondary" loading={busy} disabled={zone.trim() === catalog.timeZone} onClick={() => void save()}>
        {t('reports.time_zone_save')}
      </Button>
    </div>
  );
}

function SchedulesTab({ catalog, reloadCatalog }: { catalog: Catalog; reloadCatalog(): void }) {
  const t = useConsoleT();
  const { format } = useLocale();
  const toast = useToast();
  const { data, error, loading, reload } = useApiResource<{ schedules: Schedule[] }>('/api/admin/reports/schedules');
  const copyable = catalog.reports.filter((r) => r.copyable);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const schedules = useMemo(() => data?.schedules ?? [], [data]);
  const canCreate = copyable.length > 0 && schedules.length < catalog.scheduleLimit;

  const fresh = (): Draft => ({
    id: null,
    name: '',
    report: copyable[0]!.id,
    params: defaultParams(copyable[0]!.id),
    cadence: 'weekly',
    time: '07:00',
    weekday: '1',
    monthDay: '1',
    enabled: true,
    recipients: [],
  });

  async function remove(schedule: Schedule) {
    setProblem(null);
    try {
      await api(`/api/admin/reports/schedules/${schedule.id}`, { method: 'DELETE' });
      toast({ title: t('reports.schedule_deleted'), body: schedule.name });
      reload();
    } catch (cause) {
      setProblem(problemMessage(cause, t('reports.delete_failed')));
    } finally {
      setDeleting(null);
    }
  }

  const suspended = (s: Schedule) =>
    s.suspendedReason === 'owner_inactive'
      ? t('reports.suspended_owner_inactive', { name: person(s.owner) })
      : t('reports.suspended_owner_forbidden', { name: person(s.owner) });

  return (
    <>
      <TimeZone catalog={catalog} onSaved={() => { reloadCatalog(); reload(); }} />
      {problem && (
        <div className="mb-4">
          <Alert tone="danger">{problem}</Alert>
        </div>
      )}
      {error && <Alert tone="danger">{error}</Alert>}
      {!error && (
        <Panel
          title={t('reports.tab_schedules')}
          actions={
            copyable.length > 0 && (
              <Button size="sm" disabled={!canCreate} onClick={() => setEditing(fresh())}>
                {t('reports.schedule_new')}
              </Button>
            )
          }
        >
          {loading && !data && <SkeletonRows rows={3} cols={5} />}
          {data && schedules.length === 0 && <Empty title={t('reports.schedules_empty')} />}
          {data && schedules.length > 0 && (
            <Table stickyHeader label={t('reports.tab_schedules')}>
              <thead>
                <tr>
                  <th scope="col">{t('reports.schedules_col_name')}</th>
                  <th scope="col">{t('reports.schedules_col_when')}</th>
                  <th scope="col">{t('reports.schedules_col_recipients')}</th>
                  <th scope="col">{t('reports.schedules_col_next')}</th>
                  <th scope="col">{t('reports.schedules_col_last')}</th>
                  <th scope="col">
                    <span className="sr-only">{t('reports.schedules_col_actions')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <div className="text-ink">{s.name}</div>
                      <div className="text-sm text-muted">{t(REPORT_TITLE[s.report])}</div>
                    </td>
                    <td>{describeWhen(t, format, s)}</td>
                    <td className="text-sm">
                      {s.recipients.map((r) => (
                        <div key={r.userId}>
                          {r.stoppedAt === null
                            ? person(r)
                            : r.stoppedReason === 'forbidden'
                              ? t('reports.recipient_stopped_forbidden', { name: person(r) })
                              : t('reports.recipient_stopped_inactive', { name: person(r) })}
                        </div>
                      ))}
                    </td>
                    <td className="whitespace-nowrap">
                      {!s.enabled ? (
                        <StateBadge state="inactive">{t('reports.status_off')}</StateBadge>
                      ) : s.suspendedAt !== null ? (
                        <StateBadge state="blocked">{t('reports.status_suspended')}</StateBadge>
                      ) : (
                        format.dateTime(s.nextRunAt)
                      )}
                    </td>
                    <td>
                      {s.lastRunAt === null || s.lastRunStatus === null ? (
                        <span className="text-muted">{t('reports.status_never')}</span>
                      ) : (
                        <>
                          <StateBadge state={RUN_STATE[s.lastRunStatus] ?? 'attention'}>
                            {RUN_LABEL[s.lastRunStatus] ? t(RUN_LABEL[s.lastRunStatus]!) : s.lastRunStatus}
                          </StateBadge>
                          <div className="text-sm text-muted">{format.dateTime(s.lastRunAt)}</div>
                        </>
                      )}
                      {s.suspendedAt !== null && <div className="mt-1 text-sm text-danger">{suspended(s)}</div>}
                      {s.suspendedAt === null && s.lastRunError && (
                        <div className="mt-1 text-sm text-danger">{s.lastRunError}</div>
                      )}
                    </td>
                    <td>
                      <div className="flex justify-end gap-2">
                        {copyable.some((r) => r.id === s.report) && (
                          <>
                            <Button size="sm" variant="secondary" onClick={() => setEditing(draftOf(s))}>
                              {t('reports.edit')}
                            </Button>
                            <Button size="sm" variant="danger-quiet" onClick={() => setDeleting(s)}>
                              {t('reports.delete')}
                            </Button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      )}
      {data && (
        <p className="mt-2 text-sm text-muted">
          {t('reports.schedule_count', { count: format.number(schedules.length), limit: format.number(catalog.scheduleLimit) })}
        </p>
      )}
      {editing && (
        <ScheduleDialog
          draft={editing}
          copyable={copyable}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            toast({ title: t('reports.schedule_saved') });
            reload();
          }}
        />
      )}
      {deleting && (
        <Dialog
          open
          onClose={() => setDeleting(null)}
          title={t('reports.delete_title')}
          actions={
            <>
              <Button variant="secondary" onClick={() => setDeleting(null)}>
                {t('reports.cancel')}
              </Button>
              <Button variant="danger" onClick={() => void remove(deleting)}>
                {t('reports.delete')}
              </Button>
            </>
          }
        >
          <p>{t('reports.delete_confirm', { name: deleting.name })}</p>
        </Dialog>
      )}
    </>
  );
}

export function ReportsPage() {
  const t = useConsoleT();
  const { data, error, reload } = useApiResource<Catalog>('/api/admin/reports');
  return (
    <>
      <PageHeader title={t('console.nav.reports')} />
      {error && <Alert tone="danger">{error}</Alert>}
      {!data && !error && <SkeletonRows rows={4} />}
      {data && (
        <Tabs
          label={t('console.nav.reports')}
          tabs={[
            { id: 'run', label: t('reports.tab_run'), content: <RunTab catalog={data} /> },
            {
              id: 'schedules',
              label: t('reports.tab_schedules'),
              content: <SchedulesTab catalog={data} reloadCatalog={reload} />,
            },
          ]}
        />
      )}
    </>
  );
}
