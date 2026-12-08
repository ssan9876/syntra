import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Button,
  Check,
  Empty,
  Field,
  Panel,
  ReasonDialog,
  SkeletonRows,
  StateBadge,
  Table,
  useToast,
} from '@syntra/ui';
import { ApiError, api } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useConsoleT, type ConsoleKey } from '../../i18n/console/index.js';

/**
 * Suggested rules: what the newest snapshot says people already hold, by
 * contract attribute or org unit, that no rule explains. Nothing here creates
 * a rule. "Create rule" opens the ordinary editor prefilled.
 */

type Via = 'rule' | 'request' | 'direct' | 'source' | 'unexplained';
const VIAS: Via[] = ['rule', 'request', 'direct', 'source', 'unexplained'];

interface SuggestionResource {
  resourceKind: string;
  resourceId: string;
  resourceName: string;
  holders: number;
  via: Record<Via, number>;
  unknown: number;
  lacking: number;
  confidence: number;
  privileged: boolean;
}

interface Leaf {
  field: string;
  op: string;
  value: string;
}

export interface Suggestion {
  id: string;
  kind: 'businessRule' | 'groupRule' | 'appAssignment';
  systemId: string;
  systemName: string;
  conditionKey: string;
  condition: { all?: Leaf[]; orgUnitId?: string; orgUnitName?: string };
  matchCount: number;
  resources: SuggestionResource[];
  gainCount: number;
  confidence: number;
  sodConflicts: { ruleId: string; ruleName: string; severity: string; resourceId: string; people: number }[];
  privileged: boolean;
  blockedReason: 'sod_conflict' | 'privileged' | null;
}

interface Run {
  id: string;
  status: 'queued' | 'running' | 'complete' | 'failed';
  createdAt: string;
  finishedAt: string | null;
  snapshotAsOf: string | null;
  populationCount: number;
  suppressedCount: number;
  error: string | null;
}

interface Settings {
  minGroupSize: number;
  minConfidencePercent: number;
  minSupport: number;
  includePairs: boolean;
  runAfterSnapshot: boolean;
}

interface Overview {
  settings: Settings;
  latestRun: Run | null;
  run: Run | null;
  suggestions: Suggestion[];
}

interface Dismissal {
  id: string;
  kind: string;
  condition: Suggestion['condition'];
  resourceName: string;
  reason: string;
  dismissedAt: string;
}

type Prefill =
  | { kind: 'businessRule'; targetSystemId: string; name: string; condition: unknown; entitlementIds: string[]; grantsAccount: boolean }
  | { kind: 'groupRule'; groupId: string; condition: unknown }
  | { kind: 'appAssignment'; applicationId: string; orgUnitId: string; orgUnitName: string };

const FIELD_KEYS: Record<string, ConsoleKey> = {
  'contract.department': 'rolemining.field_department',
  'contract.jobTitle': 'rolemining.field_job_title',
  'contract.location': 'rolemining.field_location',
  'contract.employer': 'rolemining.field_employer',
  'contract.costCentre': 'rolemining.field_cost_centre',
};

const VIA_KEYS: Record<Via, ConsoleKey> = {
  rule: 'rolemining.via_rule',
  request: 'rolemining.via_request',
  direct: 'rolemining.via_direct',
  source: 'rolemining.via_source',
  unexplained: 'rolemining.via_unexplained',
};

/** The permission the editor a suggestion opens needs; the server checks it too. */
const EDITOR_PERMISSION: Record<Suggestion['kind'], string> = {
  businessRule: 'provision.manage',
  groupRule: 'directory.write',
  appAssignment: 'access.manage',
};

const problemOf = (cause: unknown, fallback: string) =>
  cause instanceof ApiError ? (cause.problem.detail ?? cause.problem.title) : fallback;

export function GovernRoleMiningTab() {
  const t = useConsoleT();
  const { format } = useLocale();
  const can = useCan();
  const toast = useToast();
  const navigate = useNavigate();
  const manage = can('govern.manage');
  const overview = useApiResource<Overview>('/api/admin/govern/role-mining');
  const dismissals = useApiResource<{ dismissals: Dismissal[] }>('/api/admin/govern/role-mining/dismissals');
  const [problem, setProblem] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [dismissing, setDismissing] = useState<Suggestion | null>(null);

  const field = (name: string) => (FIELD_KEYS[name] ? t(FIELD_KEYS[name]) : name);
  const conditionText = (condition: Suggestion['condition']) => {
    if (condition.orgUnitName !== undefined) {
      return t('rolemining.condition_org_unit', { unit: condition.orgUnitName });
    }
    const [a, b] = condition.all ?? [];
    if (a && b) {
      return t('rolemining.condition_pair', {
        field1: field(a.field),
        value1: a.value,
        field2: field(b.field),
        value2: b.value,
      });
    }
    return a ? t('rolemining.condition_single', { field: field(a.field), value: a.value }) : '';
  };

  const reloadAll = () => {
    overview.reload();
    dismissals.reload();
  };

  async function start() {
    setStarting(true);
    setProblem(null);
    try {
      await api('/api/admin/govern/role-mining/runs', { method: 'POST' });
      toast({ tone: 'success', title: t('rolemining.run_queued') });
      overview.reload();
    } catch (cause) {
      setProblem(problemOf(cause, t('rolemining.run_failed')));
    } finally {
      setStarting(false);
    }
  }

  async function open(suggestion: Suggestion) {
    setProblem(null);
    try {
      const { prefill } = await api<{ prefill: Prefill }>(
        `/api/admin/govern/role-mining/suggestions/${suggestion.id}/open`,
        { method: 'POST' },
      );
      if (prefill.kind === 'businessRule') {
        navigate(`/admin/targets/${prefill.targetSystemId}/rules`, {
          state: {
            rulePrefill: {
              name: prefill.name,
              condition: prefill.condition,
              entitlementIds: prefill.entitlementIds,
              grantsAccount: prefill.grantsAccount,
            },
          },
        });
      } else if (prefill.kind === 'groupRule') {
        navigate(`/admin/groups/${prefill.groupId}`, { state: { membershipRulePrefill: prefill.condition } });
      } else {
        navigate(`/admin/applications/${prefill.applicationId}`, {
          state: { assignOrgUnit: { id: prefill.orgUnitId, name: prefill.orgUnitName } },
        });
      }
    } catch (cause) {
      setProblem(problemOf(cause, t('rolemining.open_failed')));
    }
  }

  async function restore(dismissal: Dismissal) {
    setProblem(null);
    try {
      await api(`/api/admin/govern/role-mining/dismissals/${dismissal.id}`, { method: 'DELETE' });
      reloadAll();
    } catch (cause) {
      setProblem(problemOf(cause, t('rolemining.restore_failed')));
    }
  }

  const data = overview.data;
  const latest = data?.latestRun ?? null;

  return (
    <div className="space-y-6">
      {problem && <Alert tone="danger">{problem}</Alert>}
      {overview.error && <Alert tone="danger">{t('rolemining.load_failed')}</Alert>}

      <Panel
        title={t('rolemining.title')}
        actions={
          manage ? (
            <Button
              size="sm"
              onClick={start}
              loading={starting}
              disabled={starting || latest?.status === 'queued' || latest?.status === 'running'}
            >
              {t('rolemining.run')}
            </Button>
          ) : undefined
        }
      >
        <div className="space-y-2 p-4 text-sm">
          {!data && !overview.error && <SkeletonRows rows={2} />}
          {data && latest === null && <p className="text-muted">{t('rolemining.never_run')}</p>}
          {latest?.status === 'queued' && <StateBadge state="pending">{t('rolemining.status_queued')}</StateBadge>}
          {latest?.status === 'running' && <StateBadge state="running">{t('rolemining.status_running')}</StateBadge>}
          {latest?.status === 'failed' && (
            <Alert tone="warning">{t('rolemining.status_failed', { error: latest.error ?? '—' })}</Alert>
          )}
          {data?.run && (
            <p className="text-muted">
              {t('rolemining.run_summary', {
                time: format.dateTime(data.run.finishedAt ?? data.run.createdAt),
                asOf: data.run.snapshotAsOf ? format.dateTime(data.run.snapshotAsOf) : '—',
                people: format.number(data.run.populationCount),
              })}
              {data.run.suppressedCount > 0 && ` ${t.plural('rolemining.suppressed', data.run.suppressedCount)}`}
            </p>
          )}
        </div>
      </Panel>

      {data?.run && data.suggestions.length === 0 && <Empty title={t('rolemining.empty')} />}

      {data?.suggestions.map((suggestion) => (
        <SuggestionCard
          key={suggestion.id}
          suggestion={suggestion}
          conditionText={conditionText(suggestion.condition)}
          canCreate={can(EDITOR_PERMISSION[suggestion.kind])}
          canDismiss={manage}
          onCreate={() => open(suggestion)}
          onDismiss={() => setDismissing(suggestion)}
        />
      ))}

      {data && <SettingsPanel settings={data.settings} editable={manage} onSaved={overview.reload} />}

      <Panel title={t('rolemining.dismissed_title')}>
        {!dismissals.data && !dismissals.error && <SkeletonRows rows={1} />}
        {dismissals.data && dismissals.data.dismissals.length === 0 && <Empty title={t('rolemining.dismissed_empty')} />}
        {dismissals.data && dismissals.data.dismissals.length > 0 && (
          <Table tight label={t('rolemining.dismissed_title')}>
            <thead>
              <tr>
                <th scope="col">{t('rolemining.col_dismissed_what')}</th>
                <th scope="col">{t('rolemining.col_dismissed_reason')}</th>
                <th scope="col">{t('rolemining.col_dismissed_when')}</th>
                {manage && <th scope="col"><span className="sr-only">{t('rolemining.restore')}</span></th>}
              </tr>
            </thead>
            <tbody>
              {dismissals.data.dismissals.map((d) => (
                <tr key={d.id}>
                  <td>{t('rolemining.dismissed_what', { resource: d.resourceName, condition: conditionText(d.condition) })}</td>
                  <td>{d.reason}</td>
                  <td className="whitespace-nowrap">{format.dateTime(d.dismissedAt)}</td>
                  {manage && (
                    <td>
                      <Button size="sm" variant="secondary" onClick={() => restore(d)}>
                        {t('rolemining.restore')}
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>

      <ReasonDialog
        open={dismissing !== null}
        onClose={() => setDismissing(null)}
        title={t('rolemining.dismiss_title')}
        subject={dismissing ? conditionText(dismissing.condition) : undefined}
        label={t('rolemining.dismiss_reason')}
        maxLength={500}
        confirmLabel={t('rolemining.dismiss')}
        onSubmit={async ({ reason }) => {
          if (!dismissing) return;
          await api(`/api/admin/govern/role-mining/suggestions/${dismissing.id}/dismiss`, {
            method: 'POST',
            body: JSON.stringify({ reason }),
          });
          setDismissing(null);
          toast({ tone: 'success', title: t('rolemining.dismissed_toast') });
          reloadAll();
        }}
        errorText={(cause) => problemOf(cause, t('rolemining.dismiss_failed'))}
      />
    </div>
  );
}

function SuggestionCard({
  suggestion,
  conditionText,
  canCreate,
  canDismiss,
  onCreate,
  onDismiss,
}: {
  suggestion: Suggestion;
  conditionText: string;
  canCreate: boolean;
  canDismiss: boolean;
  onCreate(): void;
  onDismiss(): void;
}) {
  const t = useConsoleT();
  const { format } = useLocale();
  const [people, setPeople] = useState<{ total: number; people: { personId: string; displayName: string }[] } | null>(null);
  const [peopleError, setPeopleError] = useState(false);

  async function showPeople() {
    if (people) {
      setPeople(null);
      return;
    }
    setPeopleError(false);
    try {
      setPeople(await api(`/api/admin/govern/role-mining/suggestions/${suggestion.id}/people?show=gain`));
    } catch {
      setPeopleError(true);
    }
  }

  const kindText =
    suggestion.kind === 'businessRule'
      ? t('rolemining.kind_business_rule', { system: suggestion.systemName })
      : suggestion.kind === 'groupRule'
        ? t('rolemining.kind_group_rule')
        : t('rolemining.kind_app_assignment');

  return (
    <Panel
      title={conditionText}
      actions={
        <div className="flex flex-wrap gap-2">
          {suggestion.blockedReason === null && canCreate && (
            <Button size="sm" onClick={onCreate}>
              {suggestion.kind === 'appAssignment' ? t('rolemining.create_assignment') : t('rolemining.create')}
            </Button>
          )}
          {canDismiss && (
            <Button size="sm" variant="secondary" onClick={onDismiss}>
              {t('rolemining.dismiss')}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-3 p-4 text-sm">
        <p className="text-muted">
          {kindText} · {t.plural('rolemining.matches', suggestion.matchCount)} ·{' '}
          {t.plural('rolemining.gain', suggestion.gainCount)}
        </p>
        {suggestion.blockedReason === 'sod_conflict' && (
          <Alert tone="warning" title={t('rolemining.blocked_sod')}>
            <ul className="list-disc pl-5">
              {suggestion.sodConflicts.map((c) => (
                <li key={`${c.ruleId}:${c.resourceId}`}>
                  {t('rolemining.sod_line', { rule: c.ruleName, severity: c.severity, count: format.number(c.people) })}
                </li>
              ))}
            </ul>
          </Alert>
        )}
        {suggestion.blockedReason === 'privileged' && (
          <Alert tone="warning">{t('rolemining.blocked_privileged')}</Alert>
        )}
        <Table tight label={conditionText}>
          <thead>
            <tr>
              <th scope="col">{t('rolemining.col_resource')}</th>
              <th scope="col">{t('rolemining.col_holders')}</th>
              <th scope="col">{t('rolemining.col_through')}</th>
              <th scope="col">{t('rolemining.col_lacking')}</th>
            </tr>
          </thead>
          <tbody>
            {suggestion.resources.map((r) => (
              <tr key={r.resourceId}>
                <td className="text-ink">
                  {r.resourceName} {r.privileged && <StateBadge state="attention">{t('rolemining.privileged')}</StateBadge>}
                </td>
                <td className="tabular-nums">
                  {t('rolemining.holders', {
                    holders: format.number(r.holders),
                    total: format.number(suggestion.matchCount),
                  })}
                </td>
                <td>
                  {VIAS.filter((v) => r.via[v] > 0)
                    .map((v) => t('rolemining.via_entry', { label: t(VIA_KEYS[v]), count: format.number(r.via[v]) }))
                    .join(' · ')}
                </td>
                <td className="tabular-nums">{format.number(r.lacking)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
        {suggestion.gainCount > 0 && (
          <Button size="sm" variant="secondary" onClick={showPeople}>
            {people ? t('rolemining.hide_people') : t('rolemining.show_people')}
          </Button>
        )}
        {peopleError && <Alert tone="danger">{t('rolemining.people_failed')}</Alert>}
        {people && (
          <p>
            {people.people.map((p) => p.displayName).join(', ')}
            {people.total > people.people.length &&
              ` ${t('rolemining.people_more', { count: format.number(people.total - people.people.length) })}`}
          </p>
        )}
      </div>
    </Panel>
  );
}

function SettingsPanel({
  settings,
  editable,
  onSaved,
}: {
  settings: Settings;
  editable: boolean;
  onSaved(): void;
}) {
  const t = useConsoleT();
  const toast = useToast();
  const [draft, setDraft] = useState({
    minGroupSize: String(settings.minGroupSize),
    minConfidencePercent: String(settings.minConfidencePercent),
    minSupport: String(settings.minSupport),
    includePairs: settings.includePairs,
    runAfterSnapshot: settings.runAfterSnapshot,
  });
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setDraft({
      minGroupSize: String(settings.minGroupSize),
      minConfidencePercent: String(settings.minConfidencePercent),
      minSupport: String(settings.minSupport),
      includePairs: settings.includePairs,
      runAfterSnapshot: settings.runAfterSnapshot,
    });
  }, [settings]);

  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      await api('/api/admin/govern/role-mining/settings', {
        method: 'PUT',
        body: JSON.stringify({
          minGroupSize: Number(draft.minGroupSize),
          minConfidencePercent: Number(draft.minConfidencePercent),
          minSupport: Number(draft.minSupport),
          includePairs: draft.includePairs,
          runAfterSnapshot: draft.runAfterSnapshot,
        }),
      });
      toast({ tone: 'success', title: t('rolemining.settings_saved') });
      onSaved();
    } catch (cause) {
      setProblem(problemOf(cause, t('rolemining.settings_failed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('rolemining.settings_title')}>
      <div className="grid gap-4 p-4 sm:grid-cols-3">
        {problem && (
          <div className="sm:col-span-3">
            <Alert tone="danger">{problem}</Alert>
          </div>
        )}
        <Field
          label={t('rolemining.setting_min_group')}
          name="minGroupSize"
          type="number"
          min={3}
          value={draft.minGroupSize}
          onChange={(v) => setDraft({ ...draft, minGroupSize: v })}
          disabled={!editable}
        />
        <Field
          label={t('rolemining.setting_confidence')}
          name="minConfidencePercent"
          type="number"
          min={50}
          max={100}
          value={draft.minConfidencePercent}
          onChange={(v) => setDraft({ ...draft, minConfidencePercent: v })}
          disabled={!editable}
        />
        <Field
          label={t('rolemining.setting_support')}
          name="minSupport"
          type="number"
          min={1}
          value={draft.minSupport}
          onChange={(v) => setDraft({ ...draft, minSupport: v })}
          disabled={!editable}
        />
        <Check
          className="sm:col-span-3"
          checked={draft.includePairs}
          onChange={(v) => setDraft({ ...draft, includePairs: v })}
          label={t('rolemining.setting_pairs')}
          disabled={!editable}
        />
        <Check
          className="sm:col-span-3"
          checked={draft.runAfterSnapshot}
          onChange={(v) => setDraft({ ...draft, runAfterSnapshot: v })}
          label={t('rolemining.setting_after_snapshot')}
          disabled={!editable}
        />
        {editable && (
          <div className="sm:col-span-3">
            <Button size="sm" onClick={save} loading={busy} disabled={busy}>
              {t('rolemining.settings_save')}
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}
