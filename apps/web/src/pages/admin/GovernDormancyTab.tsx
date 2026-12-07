import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Alert,
  AsyncCombobox,
  Button,
  buttonClasses,
  Check,
  Empty,
  Field,
  Panel,
  SkeletonRows,
  Status,
  Table,
  useToast,
  type ComboOption,
} from '@syntra/ui';
import { api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useApiResource } from './hooks.js';

interface Settings {
  dormancyEnabled: boolean;
  dormantAfterDays: number;
  unusedAssignmentAfterDays: number | null;
  dormancyNewAccountDays: number;
  dormancyExcludeServiceAccounts: boolean;
  dormancyExcludeBreakGlass: boolean;
  dormancyExcludedGroupIds: string[];
  lastUseTrackedSince: string;
  lastUseBackfillDoneAt: string | null;
}

interface Finding {
  id: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  detail: {
    name?: string;
    login?: string;
    applicationName?: string;
    lastUseStatus?: 'used' | 'not_since';
    lastUsedAt?: string;
    idleDays?: number;
  };
}

type Tone = 'neutral' | 'warning' | 'danger';
const SEVERITY_TONE: Record<Finding['severity'], Tone> = {
  low: 'neutral',
  medium: 'warning',
  high: 'danger',
  critical: 'danger',
};

const MAX_DAYS = 3650;

/** A whole number of days in range, or null. */
const days = (text: string, min: number): number | null => {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= min && value <= MAX_DAYS ? value : null;
};

/**
 * Dormant accounts: the policy, and what it currently finds.
 *
 * The findings are the ordinary Govern findings of two kinds, read through the
 * same scoped list; removing access is an access review's decision, started
 * from here with the review scoped to them.
 */
export function GovernDormancyTab() {
  const t = useConsoleT();
  const { format } = useLocale();
  const can = useCan();
  const toast = useToast();
  const mayManage = can('govern.manage');

  const settings = useApiResource<Settings>('/api/admin/govern/settings');
  const accounts = useApiResource<{ findings: Finding[] }>(
    '/api/admin/govern/findings?status=open&kind=dormant_account&limit=500',
  );
  const assignments = useApiResource<{ findings: Finding[] }>(
    '/api/admin/govern/findings?status=open&kind=unused_assignment&limit=500',
  );

  const [enabled, setEnabled] = useState(false);
  const [dormantAfter, setDormantAfter] = useState('90');
  const [unusedOn, setUnusedOn] = useState(true);
  const [unusedAfter, setUnusedAfter] = useState('90');
  const [newAccount, setNewAccount] = useState('30');
  const [excludeService, setExcludeService] = useState(true);
  const [excludeBreakGlass, setExcludeBreakGlass] = useState(true);
  const [groups, setGroups] = useState<ComboOption[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);

  const loaded = settings.data;
  useEffect(() => {
    if (!loaded) return;
    setEnabled(loaded.dormancyEnabled);
    setDormantAfter(String(loaded.dormantAfterDays));
    setUnusedOn(loaded.unusedAssignmentAfterDays !== null);
    setUnusedAfter(String(loaded.unusedAssignmentAfterDays ?? 90));
    setNewAccount(String(loaded.dormancyNewAccountDays));
    setExcludeService(loaded.dormancyExcludeServiceAccounts);
    setExcludeBreakGlass(loaded.dormancyExcludeBreakGlass);
    // Names for the stored ids; an id whose group is gone keeps its id.
    void Promise.all(
      loaded.dormancyExcludedGroupIds.map((id) =>
        api<{ id: string; name: string }>(`/api/admin/groups/${id}`).then(
          (group) => ({ value: group.id, label: group.name }),
          () => ({ value: id, label: id }),
        ),
      ),
    ).then(setGroups);
  }, [loaded]);

  const loadGroups = async (query: string, signal: AbortSignal): Promise<ComboOption[]> => {
    const result = await api<{ groups: { id: string; name: string }[] }>(
      `/api/admin/groups?q=${encodeURIComponent(query)}&pageSize=20`,
      { signal },
    );
    return result.groups
      .filter((g) => !groups.some((chosen) => chosen.value === g.id))
      .map((g) => ({ value: g.id, label: g.name }));
  };

  async function save() {
    const dormantDays = days(dormantAfter, 1);
    const unusedDays = unusedOn ? days(unusedAfter, 1) : null;
    const newDays = days(newAccount, 0);
    const marked: Record<string, string> = {};
    if (dormantDays === null) marked.dormantAfterDays = t('dormancy.invalid_days', { min: '1' });
    if (unusedOn && unusedDays === null) marked.unusedAssignmentAfterDays = t('dormancy.invalid_days', { min: '1' });
    if (newDays === null) marked.dormancyNewAccountDays = t('dormancy.invalid_days', { min: '0' });
    setErrors(marked);
    if (Object.keys(marked).length > 0) return;

    setBusy(true);
    setProblem(null);
    try {
      await api('/api/admin/govern/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          dormancyEnabled: enabled,
          dormantAfterDays: dormantDays,
          unusedAssignmentAfterDays: unusedDays,
          dormancyNewAccountDays: newDays,
          dormancyExcludeServiceAccounts: excludeService,
          dormancyExcludeBreakGlass: excludeBreakGlass,
          dormancyExcludedGroupIds: groups.map((g) => g.value),
        }),
      });
      toast({ tone: 'success', title: t('dormancy.saved') });
      settings.reload();
    } catch (cause) {
      setProblem(problemMessage(cause, t('dormancy.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  async function runNow() {
    setRunning(true);
    try {
      await api('/api/admin/govern/dormancy/run', { method: 'POST', body: '{}' });
      toast({ tone: 'success', title: t('dormancy.queued') });
    } catch (cause) {
      setProblem(problemMessage(cause, t('dormancy.not_queued')));
    } finally {
      setRunning(false);
    }
  }

  const lastUse = (finding: Finding): string => {
    const at = finding.detail.lastUsedAt;
    if (at === undefined) return '';
    return finding.detail.lastUseStatus === 'used'
      ? format.date(at)
      : t('dormancy.not_since', { date: format.date(at) });
  };

  const severity = (finding: Finding) => (
    <Status tone={SEVERITY_TONE[finding.severity]}>{t(`dormancy.severity_${finding.severity}`)}</Status>
  );

  const loadError = settings.error ?? accounts.error ?? assignments.error;
  const accountRows = accounts.data?.findings ?? [];
  const assignmentRows = assignments.data?.findings ?? [];

  return (
    <div className="space-y-6">
      {loadError && <Alert tone="danger">{t('dormancy.load_failed')}</Alert>}

      <Panel title={t('dormancy.policy_title')} bodyClassName="p-4 space-y-4">
        {!loaded && settings.loading && <SkeletonRows rows={4} />}
        {loaded && (
          <>
            {problem && <Alert tone="danger">{problem}</Alert>}
            <p className="text-muted">
              {t('dormancy.tracked_since', { date: format.date(loaded.lastUseTrackedSince) })}{' '}
              {loaded.lastUseBackfillDoneAt === null && t('dormancy.backfill_running')}
            </p>

            <Check name="dormancyEnabled" checked={enabled} onChange={setEnabled} disabled={!mayManage} label={t('dormancy.enabled')} />
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                name="dormantAfterDays"
                label={t('dormancy.dormant_after')}
                inputMode="numeric"
                value={dormantAfter}
                onChange={setDormantAfter}
                error={errors.dormantAfterDays}
                readOnly={!mayManage}
              />
              <Field
                name="dormancyNewAccountDays"
                label={t('dormancy.new_account_days')}
                inputMode="numeric"
                value={newAccount}
                onChange={setNewAccount}
                error={errors.dormancyNewAccountDays}
                readOnly={!mayManage}
              />
            </div>

            <Check name="unusedOn" checked={unusedOn} onChange={setUnusedOn} disabled={!mayManage} label={t('dormancy.unused_enabled')} />
            {unusedOn && (
              <Field
                name="unusedAssignmentAfterDays"
                label={t('dormancy.unused_after')}
                inputMode="numeric"
                value={unusedAfter}
                onChange={setUnusedAfter}
                error={errors.unusedAssignmentAfterDays}
                readOnly={!mayManage}
                className="max-w-xs"
              />
            )}

            <Check name="excludeService" checked={excludeService} onChange={setExcludeService} disabled={!mayManage} label={t('dormancy.exclude_service')} />
            <Check name="excludeBreakGlass" checked={excludeBreakGlass} onChange={setExcludeBreakGlass} disabled={!mayManage} label={t('dormancy.exclude_break_glass')} />

            <fieldset className="space-y-2">
              <legend className="font-medium text-ink">{t('dormancy.excluded_groups')}</legend>
              {groups.length === 0 && <p className="text-muted">{t('dormancy.no_groups')}</p>}
              <ul className="flex flex-wrap gap-2">
                {groups.map((group) => (
                  <li key={group.value} className="flex items-center gap-1 rounded border border-border-subtle px-2 py-1">
                    <span>{group.label}</span>
                    {mayManage && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setGroups((current) => current.filter((g) => g.value !== group.value))}
                      >
                        {t('dormancy.remove_group', { name: group.label })}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              {mayManage && (
                <AsyncCombobox
                  name="excludedGroup"
                  label={t('dormancy.group_search')}
                  value={null}
                  onChange={(option) => {
                    if (option !== null) setGroups((current) => [...current, option]);
                  }}
                  load={loadGroups}
                  className="max-w-md"
                />
              )}
            </fieldset>

            {mayManage && (
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" loading={busy} onClick={() => void save()}>
                  {t('dormancy.save')}
                </Button>
                <Button variant="secondary" loading={running} onClick={() => void runNow()}>
                  {t('dormancy.run')}
                </Button>
              </div>
            )}
          </>
        )}
      </Panel>

      {loaded && !loaded.dormancyEnabled && <Alert tone="info">{t('dormancy.off')}</Alert>}

      {(accountRows.length > 0 || assignmentRows.length > 0) && mayManage && (
        <div className="flex justify-end">
          <Link to="/admin/govern/campaigns/new?dormant=1" className={buttonClasses('secondary')}>
            {t('dormancy.review')}
          </Link>
        </div>
      )}

      <Panel title={t('dormancy.accounts_title')}>
        {!accounts.data && accounts.loading && <SkeletonRows rows={4} cols={5} />}
        {accounts.data && accountRows.length === 0 && (
          <div className="p-6">
            <Empty title={t('dormancy.accounts_empty')} />
          </div>
        )}
        {accountRows.length > 0 && (
          <Table label={t('dormancy.accounts_title')}>
            <thead>
              <tr>
                <th scope="col">{t('dormancy.col_person')}</th>
                <th scope="col">{t('dormancy.col_login')}</th>
                <th scope="col">{t('dormancy.col_last_sign_in')}</th>
                <th scope="col">{t('dormancy.col_idle')}</th>
                <th scope="col">{t('dormancy.col_severity')}</th>
              </tr>
            </thead>
            <tbody>
              {accountRows.map((finding) => (
                <tr key={finding.id}>
                  <td className="text-ink">{finding.detail.name}</td>
                  <td>{finding.detail.login}</td>
                  <td>{lastUse(finding)}</td>
                  <td>{format.number(finding.detail.idleDays ?? 0)}</td>
                  <td>{severity(finding)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>

      <Panel title={t('dormancy.assignments_title')}>
        {!assignments.data && assignments.loading && <SkeletonRows rows={4} cols={4} />}
        {assignments.data && assignmentRows.length === 0 && (
          <div className="p-6">
            <Empty title={t('dormancy.assignments_empty')} />
          </div>
        )}
        {assignmentRows.length > 0 && (
          <Table label={t('dormancy.assignments_title')}>
            <thead>
              <tr>
                <th scope="col">{t('dormancy.col_person')}</th>
                <th scope="col">{t('dormancy.col_application')}</th>
                <th scope="col">{t('dormancy.col_last_opened')}</th>
                <th scope="col">{t('dormancy.col_idle')}</th>
              </tr>
            </thead>
            <tbody>
              {assignmentRows.map((finding) => (
                <tr key={finding.id}>
                  <td className="text-ink">{finding.detail.name}</td>
                  <td>{finding.detail.applicationName}</td>
                  <td>{lastUse(finding)}</td>
                  <td>{format.number(finding.detail.idleDays ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
    </div>
  );
}
