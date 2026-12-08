import { useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Check,
  ErrorSummary,
  Field,
  FormActions,
  Panel,
  Select,
  SkeletonRows,
  Status,
  useToast,
} from '@syntra/ui';
import { useApiResource } from './hooks.js';
import { formFieldErrors, summaryErrors } from './RecordPanel.js';
import { useUnsavedGuard } from './useUnsavedGuard.js';
import { ApiError, api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useConsoleT, type ConsoleT } from '../../i18n/console/index.js';
import { useLocale } from '../../i18n/LocaleProvider.js';

/** One entry of `routes` in `GET /api/admin/policy`: a rule whose outcome is `federate`. */
export interface RoutingRule {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  upstreamIdpId: string;
  applicationIds: string[];
  loginDomains: string[];
  ipRanges: string[];
  daysOfWeek: number[];
  startMinute: number | null;
  endMinute: number | null;
  timezone: string | null;
}

interface Policy {
  /** Authorization rules. Named so a reorder keeps them, in their own order. */
  rules: Array<{ id: string }>;
  routes?: RoutingRule[];
  /** Windows sign-in rules, kept the same way. */
  negotiate?: Array<{ id: string }>;
}

interface Draft {
  name: string;
  upstreamIdpId: string;
  loginDomains: string;
  ipRanges: string;
  applicationIds: string[];
  daysOfWeek: number[];
  /** `HH:MM`, or empty for no time window. */
  startTime: string;
  endTime: string;
  timezone: string;
  enabled: boolean;
}

const EMPTY: Draft = {
  name: '',
  upstreamIdpId: '',
  loginDomains: '',
  ipRanges: '',
  applicationIds: [],
  daysOfWeek: [],
  startTime: '',
  endTime: '',
  timezone: '',
  enabled: true,
};

const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** `08:30` → 510. Null for an empty or malformed value. */
function minuteOf(time: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const minute = Number(match[1]) * 60 + Number(match[2]);
  return minute <= 1439 ? minute : null;
}

function knownTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const TIMEZONES: string[] =
  typeof Intl.supportedValuesOf === 'function' ? ['UTC', ...Intl.supportedValuesOf('timeZone')] : ['UTC'];

/** Sunday is 0, as the API counts. 4 January 1970 was a Sunday. */
const dayNames = (locale: string) =>
  [0, 1, 2, 3, 4, 5, 6].map((day) =>
    new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(1970, 0, 4 + day))),
  );

/** Monday first in the form; the values stay the API's. */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

const draftOf = (rule: RoutingRule): Draft => ({
  name: rule.name,
  upstreamIdpId: rule.upstreamIdpId,
  loginDomains: rule.loginDomains.join(', '),
  ipRanges: rule.ipRanges.join(', '),
  applicationIds: rule.applicationIds,
  daysOfWeek: rule.daysOfWeek,
  startTime: rule.startMinute === null ? '' : clock(rule.startMinute),
  endTime: rule.endMinute === null ? '' : clock(rule.endMinute),
  timezone: rule.timezone ?? '',
  enabled: rule.enabled,
});

const list = (value: string) =>
  value
    .split(/[\s,]+/)
    .map((v) => v.trim())
    .filter(Boolean);

/** `@Contoso.com` → `contoso.com`: the API matches the lower-case domain, whole. */
const domains = (value: string) => list(value).map((d) => d.replace(/^@/, '').toLowerCase());

const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** The whole rule, as `PUT /api/admin/policy/rules/:id` replaces it. */
function bodyOf(draft: Draft) {
  const scheduled = draft.daysOfWeek.length > 0 || draft.startTime !== '' || draft.endTime !== '';
  return {
    name: draft.name.trim(),
    enabled: draft.enabled,
    outcome: 'federate',
    upstreamIdpId: draft.upstreamIdpId,
    loginDomains: domains(draft.loginDomains),
    ipRanges: list(draft.ipRanges),
    applicationIds: draft.applicationIds,
    daysOfWeek: [...draft.daysOfWeek].sort((a, b) => a - b),
    startMinute: minuteOf(draft.startTime),
    endMinute: minuteOf(draft.endTime),
    // A timezone means nothing without days or hours to read in it.
    timezone: scheduled && draft.timezone.trim() !== '' ? draft.timezone.trim() : null,
  };
}

/**
 * A stored rule with one thing changed, for the enable switch. The stored
 * timezone goes back as it came.
 */
const storedBody = (rule: RoutingRule, enabled: boolean) => ({
  ...bodyOf({ ...draftOf(rule), enabled }),
  timezone: rule.timezone,
});

/** The conditions in words. */
function conditions(
  rule: RoutingRule,
  t: ConsoleT,
  days: string[],
  applicationName: (id: string) => string | undefined,
): string {
  const parts: string[] = [];
  if (rule.loginDomains.length > 0) {
    parts.push(t('routing.when_domains', { domains: rule.loginDomains.map((d) => `@${d}`).join(', ') }));
  }
  if (rule.ipRanges.length > 0) parts.push(t('routing.when_addresses', { addresses: rule.ipRanges.join(', ') }));
  if (rule.applicationIds.length > 0) {
    const names = rule.applicationIds.map(applicationName);
    parts.push(
      names.every((name) => name !== undefined)
        ? t('routing.when_application_names', { applications: names.join(', ') })
        : t.plural('routing.when_applications', rule.applicationIds.length),
    );
  }
  if (rule.daysOfWeek.length > 0) {
    parts.push(
      DAY_ORDER.filter((day) => rule.daysOfWeek.includes(day))
        .map((day) => days[day])
        .join(', '),
    );
  }
  if (rule.startMinute !== null && rule.endMinute !== null) {
    parts.push(
      t('routing.when_hours', {
        from: clock(rule.startMinute),
        to: clock(rule.endMinute),
        timezone: rule.timezone ?? 'UTC',
      }),
    );
  }
  return parts.length > 0 ? parts.join(' · ') : t('routing.when_always');
}

/**
 * The sign-in routing rules: which upstream identity provider a sign-in goes
 * to. The first enabled rule that matches decides; a sign-in no rule matches
 * stays on Syntra's own sign-in page.
 */
export function SignInRoutingRules({
  upstreams,
}: {
  upstreams: Array<{ id: string; name: string; enabled: boolean }>;
}) {
  const t = useConsoleT();
  const can = useCan();
  const mayManage = can('policy.manage');
  const toast = useToast();
  const { data: policy, error, reload } = useApiResource<Policy>(
    can('policy.read') ? '/api/admin/policy' : null,
  );
  const { data: catalog } = useApiResource<{ applications: Array<{ id: string; name: string }> }>(
    can('policy.read') && can('access.read') ? '/api/admin/applications' : null,
  );
  const { locale } = useLocale();
  const days = useMemo(() => dayNames(locale), [locale]);

  /** The rule in the form: an id, `new`, or null when the form is closed. */
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [baseline, setBaseline] = useState<Draft>(EMPTY);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const dirty = editing !== null && JSON.stringify(draft) !== JSON.stringify(baseline);
  const unsaved = useUnsavedGuard(dirty);

  if (!can('policy.read')) return null;

  const routes = policy?.routes ?? [];
  const providerName = (id: string) => upstreams.find((u) => u.id === id)?.name ?? id;
  const stored = routes.find((rule) => rule.id === editing) ?? null;
  const applications = catalog?.applications ?? null;
  const applicationName = (id: string) => applications?.find((application) => application.id === id)?.name;
  /** Applications the rule names that the list does not hold: kept, and not shown as a box. */
  const unlisted = draft.applicationIds.filter((id) => applicationName(id) === undefined);
  const flip = <T,>(values: T[], value: T, on: boolean) =>
    on ? [...values.filter((v) => v !== value), value] : values.filter((v) => v !== value);
  const set = <K extends keyof Draft>(key: K) => (value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const labels: Record<string, string> = {
    name: t('routing.name'),
    upstreamIdpId: t('routing.provider'),
    loginDomains: t('routing.domains'),
    ipRanges: t('routing.addresses'),
    applicationIds: t('routing.applications'),
    daysOfWeek: t('routing.days'),
    startMinute: t('routing.from_time'),
    endMinute: t('routing.to_time'),
    timezone: t('routing.timezone'),
  };

  function open(rule: RoutingRule | null) {
    const next = rule
      ? draftOf(rule)
      : { ...EMPTY, upstreamIdpId: upstreams.length === 1 ? upstreams[0]!.id : '' };
    setDraft(next);
    setBaseline(next);
    setFields({});
    setFormError(null);
    setActionError(null);
    setEditing(rule ? rule.id : 'new');
  }

  /** What the form can refuse before the API is asked. */
  function check(): Record<string, string> {
    const found: Record<string, string> = {};
    if (draft.name.trim() === '') found.name = t('routing.name_required');
    if (draft.upstreamIdpId === '') found.upstreamIdpId = t('routing.provider_required');
    const bad = domains(draft.loginDomains).find((domain) => !DOMAIN.test(domain));
    if (bad !== undefined) found.loginDomains = t('routing.domain_invalid', { domain: bad });
    if (draft.startTime !== '' && draft.endTime === '') found.endMinute = t('routing.time_both');
    if (draft.startTime === '' && draft.endTime !== '') found.startMinute = t('routing.time_both');
    const zone = draft.timezone.trim();
    if (zone !== '' && !knownTimezone(zone)) found.timezone = t('routing.timezone_invalid', { timezone: zone });
    return found;
  }

  async function save() {
    const found = check();
    setFields(found);
    setFormError(null);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    try {
      await api(editing === 'new' ? '/api/admin/policy/rules' : `/api/admin/policy/rules/${editing}`, {
        method: editing === 'new' ? 'POST' : 'PUT',
        body: JSON.stringify(bodyOf(draft)),
      });
      toast({ tone: 'success', title: t('routing.saved', { name: draft.name.trim() }) });
      setEditing(null);
      reload();
    } catch (cause) {
      const marked = formFieldErrors(cause);
      setFields(marked);
      setFormError(
        Object.keys(marked).length > 0
          ? null
          : cause instanceof ApiError
            ? (cause.problem.detail ?? cause.problem.title)
            : t('routing.not_saved', { name: draft.name.trim() }),
      );
    } finally {
      setBusy(false);
    }
  }

  async function act(
    rule: RoutingRule,
    failed: 'routing.not_moved' | 'routing.not_saved' | 'routing.not_removed',
    call: () => Promise<unknown>,
  ) {
    setActionError(null);
    try {
      await call();
      reload();
    } catch (cause) {
      setActionError(problemMessage(cause, t(failed, { name: rule.name })));
    }
  }

  const toggle = (rule: RoutingRule) =>
    act(rule, 'routing.not_saved', () =>
      api(`/api/admin/policy/rules/${rule.id}`, {
        method: 'PUT',
        body: JSON.stringify(storedBody(rule, !rule.enabled)),
      }),
    );

  const remove = (rule: RoutingRule) =>
    act(rule, 'routing.not_removed', async () => {
      await api(`/api/admin/policy/rules/${rule.id}`, { method: 'DELETE' });
      if (editing === rule.id) setEditing(null);
    });

  function move(index: number, delta: number) {
    const target = index + delta;
    if (!policy || target < 0 || target >= routes.length) return;
    const ids = routes.map((rule) => rule.id);
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    // The order names every rule in the policy. Authorization and Windows
    // sign-in rules are evaluated on their own and keep their own order.
    const ruleIds = [
      ...policy.rules.map((rule) => rule.id),
      ...ids,
      ...(policy.negotiate ?? []).map((rule) => rule.id),
    ];
    void act(routes[index]!, 'routing.not_moved', () =>
      api('/api/admin/policy/rules/order', { method: 'PUT', body: JSON.stringify({ ruleIds }) }),
    );
  }

  const unconditional =
    list(draft.loginDomains).length === 0 &&
    list(draft.ipRanges).length === 0 &&
    draft.applicationIds.length === 0 &&
    draft.daysOfWeek.length === 0 &&
    draft.startTime === '' &&
    draft.endTime === '';

  return (
    <Panel
      title={t('routing.title')}
      actions={
        mayManage && upstreams.length > 0 && editing === null ? (
          <Button size="sm" variant="secondary" onClick={() => open(null)}>
            {t('routing.add')}
          </Button>
        ) : undefined
      }
    >
      {unsaved.prompt}
      {error && (
        <div className="p-4">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}
      {actionError && (
        <div className="p-4">
          <Alert tone="danger">{actionError}</Alert>
        </div>
      )}
      {!error && !policy && <SkeletonRows rows={2} cols={3} />}

      {policy && routes.length === 0 && editing === null && (
        <p className="p-4 text-sm text-muted">{t('routing.empty')}</p>
      )}

      {policy && routes.length > 0 && (
        <ol className="divide-y divide-border-subtle">
          {routes.map((rule, index) => (
            <li key={rule.id} className="flex flex-wrap items-start gap-3 p-4">
              <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-2 text-sm font-medium tabular-nums text-muted">
                {index + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink">{rule.name}</span>
                  <span className="text-muted">{t('routing.to', { provider: providerName(rule.upstreamIdpId) })}</span>
                  {!rule.enabled && <Status tone="neutral">{t('routing.disabled')}</Status>}
                </div>
                <p className="mt-1 text-sm text-muted">{conditions(rule, t, days, applicationName)}</p>
              </div>
              {mayManage && (
                <div className="flex shrink-0 flex-wrap gap-1">
                  {index > 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('routing.move_up_named', { name: rule.name })}
                      onClick={() => move(index, -1)}
                    >
                      {t('routing.move_up')}
                    </Button>
                  )}
                  {index < routes.length - 1 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('routing.move_down_named', { name: rule.name })}
                      onClick={() => move(index, 1)}
                    >
                      {t('routing.move_down')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('routing.edit_named', { name: rule.name })}
                    onClick={() => open(rule)}
                  >
                    {t('routing.edit')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t(rule.enabled ? 'routing.disable_named' : 'routing.enable_named', {
                      name: rule.name,
                    })}
                    onClick={() => void toggle(rule)}
                  >
                    {t(rule.enabled ? 'routing.disable' : 'routing.enable')}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger-quiet"
                    aria-label={t('routing.remove_named', { name: rule.name })}
                    onClick={() => void remove(rule)}
                  >
                    {t('routing.remove')}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}

      {editing !== null && (
        <form
          noValidate
          className="space-y-4 border-t border-border-subtle p-4"
          aria-label={editing === 'new' ? t('routing.new_title') : t('routing.edit_title', { name: stored?.name ?? '' })}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <h3 className="text-sm font-semibold text-ink">
            {editing === 'new' ? t('routing.new_title') : t('routing.edit_title', { name: stored?.name ?? '' })}
          </h3>
          <ErrorSummary
            errors={summaryErrors(fields, labels, formError)}
            {...(Object.keys(fields).length === 0 ? { title: t('routing.not_saved_title') } : {})}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              name="name"
              label={t('routing.name')}
              value={draft.name}
              onChange={set('name')}
              error={fields.name}
              required
            />
            <Select
              name="upstreamIdpId"
              label={t('routing.provider')}
              value={draft.upstreamIdpId}
              onChange={set('upstreamIdpId')}
              options={[
                ...(draft.upstreamIdpId === '' ? [{ value: '', label: t('routing.provider_choose') }] : []),
                ...upstreams.map((upstream) => ({ value: upstream.id, label: upstream.name })),
              ]}
              error={fields.upstreamIdpId}
              warning={
                upstreams.find((u) => u.id === draft.upstreamIdpId)?.enabled === false
                  ? t('routing.provider_disabled', { provider: providerName(draft.upstreamIdpId) })
                  : undefined
              }
            />
            <Field
              name="loginDomains"
              label={t('routing.domains')}
              value={draft.loginDomains}
              onChange={set('loginDomains')}
              placeholder="contoso.com, fabrikam.com"
              error={fields.loginDomains}
              spellCheck={false}
              autoComplete="off"
            />
            <Field
              name="ipRanges"
              label={t('routing.addresses')}
              value={draft.ipRanges}
              onChange={set('ipRanges')}
              placeholder="203.0.113.0/24, 198.51.100.7"
              error={fields.ipRanges}
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          {applications !== null && applications.length > 0 && (
            <fieldset>
              <legend className="text-sm font-medium text-ink">{t('routing.applications')}</legend>
              <div className="mt-2 grid max-h-48 gap-2 overflow-y-auto sm:grid-cols-2">
                {applications.map((application) => (
                  <Check
                    key={application.id}
                    name="applicationIds"
                    checked={draft.applicationIds.includes(application.id)}
                    onChange={(on) => set('applicationIds')(flip(draft.applicationIds, application.id, on))}
                    label={application.name}
                  />
                ))}
              </div>
            </fieldset>
          )}
          {unlisted.length > 0 && (
            <p className="text-sm text-muted">{t.plural('routing.kept_applications', unlisted.length)}</p>
          )}
          <fieldset>
            <legend className="text-sm font-medium text-ink">{t('routing.days')}</legend>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
              {DAY_ORDER.map((day) => (
                <Check
                  key={day}
                  name="daysOfWeek"
                  checked={draft.daysOfWeek.includes(day)}
                  onChange={(on) => set('daysOfWeek')(flip(draft.daysOfWeek, day, on))}
                  label={days[day]}
                />
              ))}
            </div>
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field
              name="startMinute"
              type="time"
              label={t('routing.from_time')}
              value={draft.startTime}
              onChange={set('startTime')}
              error={fields.startMinute}
            />
            <Field
              name="endMinute"
              type="time"
              label={t('routing.to_time')}
              value={draft.endTime}
              onChange={set('endTime')}
              error={fields.endMinute}
            />
            <Field
              name="timezone"
              label={t('routing.timezone')}
              value={draft.timezone}
              onChange={set('timezone')}
              placeholder="UTC"
              list="routing-timezones"
              error={fields.timezone}
              spellCheck={false}
              autoComplete="off"
            />
            <datalist id="routing-timezones">
              {TIMEZONES.map((zone) => (
                <option key={zone} value={zone} />
              ))}
            </datalist>
          </div>
          {unconditional && draft.upstreamIdpId !== '' && (
            <Alert tone="warning">
              {t('routing.every_sign_in', { provider: providerName(draft.upstreamIdpId) })}
            </Alert>
          )}
          <Check name="enabled" checked={draft.enabled} onChange={set('enabled')} label={t('routing.enabled_label')} />
          <FormActions
            status={
              dirty ? (
                <Status tone="neutral" glyph="dot">
                  {t('routing.unsaved')}
                </Status>
              ) : undefined
            }
          >
            <Button type="button" variant="secondary" onClick={() => setEditing(null)}>
              {t('routing.cancel')}
            </Button>
            <Button type="submit" variant="primary" loading={busy}>
              {t('routing.save')}
            </Button>
          </FormActions>
        </form>
      )}
    </Panel>
  );
}
