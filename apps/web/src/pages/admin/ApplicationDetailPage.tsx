import { useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { Alert, Button, Empty, Panel, Select, SkeletonRows, type ComboOption } from '@syntra/ui';
import { ApiError, api } from '../../session/api.js';
import { useApiResource } from './hooks.js';
import { GroupPicker, UserPicker } from './PickerNote.js';
import { SaveAsCatalogEntry } from './SaveAsCatalogEntry.js';
import { PageHeader } from './PageHeader.js';
import { ApplicationSso } from './ApplicationSso.js';
import { ApplicationLdap } from './ApplicationLdap.js';
import { ApplicationLdapActivity } from './ApplicationLdapActivity.js';
import { ApplicationRadius } from './ApplicationRadius.js';
import { ApplicationSsh } from './ApplicationSsh.js';
import { ApplicationProxy } from './ApplicationProxy.js';
import { AppLogoPicker } from './AppLogoPicker.js';
import { ApplicationDangerZone } from './ApplicationDangerZone.js';
import type { ApplicationIconView } from '@syntra/contracts';

type SubjectType = 'user' | 'group' | 'orgUnit';

interface Assignment {
  id: string;
  subjectType: SubjectType;
  userId: string | null;
  groupId: string | null;
  orgUnitId: string | null;
  /** Who it covers, by name; null once that record is gone. */
  name?: string | null;
}

interface Named {
  id: string;
  name: string;
}

const LABELS: Record<SubjectType, string> = {
  user: 'User',
  group: 'Group',
  orgUnit: 'Org unit',
};

export function ApplicationDetailPage() {
  const { id } = useParams<{ id: string }>();

  const {
    data: assignmentsData,
    error,
    loading,
    reload,
  } = useApiResource<{ assignments: Assignment[] }>(
    id ? `/api/admin/applications/${id}/assignments` : null,
  );
  const { data: orgUnitsData } = useApiResource<{ orgUnits: Named[] }>('/api/admin/org-units');
  // The application itself, for its name and logo. There is no single-record
  // read; the list carries both, and a catalog is tens of rows, not
  // thousands.
  const { data: applicationsData, reload: reloadApplications } = useApiResource<{
    applications: {
      id: string;
      name: string;
      slug?: string;
      status?: string;
      type?: string;
      launchUrl?: string | null;
      icon?: ApplicationIconView;
    }[];
  }>('/api/admin/applications');
  const application = applicationsData?.applications?.find((row) => row.id === id) ?? null;
  const [savedIcon, setSavedIcon] = useState<ApplicationIconView | undefined>(undefined);
  const [savingToCatalog, setSavingToCatalog] = useState(false);

  const orgUnits = orgUnitsData?.orgUnits ?? [];
  const assignments = assignmentsData?.assignments ?? null;

  const [problem, setProblem] = useState<string | null>(null);
  // An org unit handed over by Governance's suggested rules: chosen, not yet
  // assigned. Assign is still the administrator's click.
  const location = useLocation();
  const suggestedUnit = (location.state as { assignOrgUnit?: { id: string; name: string } } | null)?.assignOrgUnit;
  const [chosen, setChosen] = useState<Record<SubjectType, ComboOption | null>>({
    user: null,
    group: null,
    orgUnit: suggestedUnit ? { value: suggestedUnit.id, label: suggestedUnit.name } : null,
  });
  const choose = (type: SubjectType) => (option: ComboOption | null) =>
    setChosen((current) => ({ ...current, [type]: option }));

  // Named by the server. A record deleted since it was assigned has no name.
  const nameOf = (assignment: Assignment): string =>
    assignment.name ??
    (assignment.subjectType === 'user'
      ? 'Deleted user'
      : assignment.subjectType === 'group'
        ? 'Deleted group'
        : 'Deleted org unit');

  const assigned = (key: 'userId' | 'groupId') =>
    new Set((assignments ?? []).map((row) => row[key]).filter((v): v is string => v !== null));

  /**
   * The refusal, rendered.
   *
   * Both of these had no catch at all. A 403 -- which is the ORDINARY case
   * here, because `access.read` is enough to open this page and not enough to
   * change it -- was an unhandled rejection, and the button appeared to do
   * nothing at all. The reader had no way to learn that the thing they were
   * clicking was not theirs to click.
   */
  const report = (cause: unknown) =>
    setProblem(
      cause instanceof ApiError
        ? (cause.problem.detail ?? cause.problem.title)
        : 'Assignment not changed.',
    );

  async function assign(type: SubjectType) {
    const subjectId = chosen[type]?.value;
    if (!subjectId) return;
    setProblem(null);
    try {
      await api(`/api/admin/applications/${id}/assignments`, {
        method: 'POST',
        body: JSON.stringify({ type, id: subjectId }),
      });
      setChosen((current) => ({ ...current, [type]: null }));
      reload();
    } catch (cause) {
      report(cause);
    }
  }

  async function unassign(assignmentId: string) {
    setProblem(null);
    try {
      await api(`/api/admin/applications/${id}/assignments/${assignmentId}`, {
        method: 'DELETE',
      });
      reload();
    } catch (cause) {
      report(cause);
    }
  }

  const picker = (type: SubjectType) => (
    <div className="flex flex-wrap items-end gap-2">
      {type === 'user' ? (
        <UserPicker
          name="pick-user"
          label={LABELS.user}
          value={chosen.user}
          onChange={choose('user')}
          exclude={assigned('userId')}
          className="min-w-56 flex-1"
        />
      ) : type === 'group' ? (
        <GroupPicker
          name="pick-group"
          label={LABELS.group}
          value={chosen.group}
          onChange={choose('group')}
          exclude={assigned('groupId')}
          className="min-w-56 flex-1"
        />
      ) : (
        // The org unit list is the whole tree, not a page.
        <Select
          name="pick-orgUnit"
          label={LABELS.orgUnit}
          value={chosen.orgUnit?.value ?? ''}
          onChange={(value) =>
            choose('orgUnit')(
              value === '' ? null : { value, label: orgUnits.find((u) => u.id === value)?.name ?? value },
            )
          }
          options={[
            { value: '', label: 'Choose one…' },
            ...orgUnits.map((row) => ({ value: row.id, label: row.name })),
          ]}
          className="min-w-56 flex-1"
        />
      )}
      <Button onClick={() => assign(type)} disabled={!chosen[type]}>
        Assign
      </Button>
    </div>
  );

  return (
    <>
      <PageHeader
        title={application?.name ?? 'Application'}
        actions={
          application && id && !savingToCatalog ? (
            <Button variant="secondary" size="sm" onClick={() => setSavingToCatalog(true)}>
              Save as catalog entry
            </Button>
          ) : undefined
        }
      />

      {savingToCatalog && id && (
        <div className="mb-6">
          <SaveAsCatalogEntry applicationId={id} onDone={() => setSavingToCatalog(false)} />
        </div>
      )}

      {application && id && (
        <div className="mb-6">
          <AppLogoPicker
            applicationId={id}
            name={application.name}
            icon={savedIcon !== undefined ? savedIcon : application.icon ?? null}
            onSaved={setSavedIcon}
          />
        </div>
      )}

      {error && <Alert tone="danger">{error}</Alert>}
      {problem && <Alert tone="warning">{problem}</Alert>}

      {loading && !error && (
        <Panel>
          <SkeletonRows rows={3} cols={2} />
        </Panel>
      )}

      {!loading && assignments && (
        <Panel
          title="Assigned to"
        >
          <div className="space-y-4 p-4">
            {assignments.length === 0 && (
              <Empty title="No assignments yet" />
            )}

            {assignments.length > 0 && (
              <ul className="divide-y divide-border-subtle">
                {assignments.map((assignment) => (
                  <li key={assignment.id} className="flex items-center justify-between py-2">
                    <span>
                      <span className="text-sm text-muted">{LABELS[assignment.subjectType]}</span>
                      <span className="ml-2 font-medium text-ink">{nameOf(assignment)}</span>
                    </span>
                    {/* `danger-quiet`: this takes the tile away from
                        everybody the assignment covers. */}
                    <Button
                      size="sm"
                      variant="danger-quiet"
                      onClick={() => unassign(assignment.id)}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}

            <div className="space-y-3 border-t border-border-subtle pt-4">
              {picker('user')}
              {picker('group')}
              {picker('orgUnit')}
            </div>
          </div>
        </Panel>
      )}

      {/*
        Below the assignments, because who holds it is the question people
        arrive with and how it signs in is the question they come back for.
        Renders nothing when the application uses neither protocol.
      */}
      {id && (
        <div className="mt-4 space-y-4">
          <ApplicationSso
            applicationId={id}
            // Undefined until the application is read, so the SAML panel does
            // not warn about an empty launch address it simply has not seen.
            launchUrl={application ? (application.launchUrl ?? null) : undefined}
            onApplicationSaved={reloadApplications}
          />
          {application?.type === 'ldap' && <ApplicationLdap applicationId={id} />}
          {application?.type === 'ldap' && <ApplicationLdapActivity applicationId={id} />}
          {application?.type === 'radius' && <ApplicationRadius applicationId={id} />}
          {application?.type === 'ssh' && <ApplicationSsh applicationId={id} slug={application.slug ?? ''} />}
          {application?.type === 'proxy' && (
            <ApplicationProxy applicationId={id} slug={application.slug ?? 'app'} />
          )}
        </div>
      )}

      {/*
        Last on the page, where nobody arrives by scrolling past it on the way
        to something else.
      */}
      {application && (
        <div className="mt-8">
          <ApplicationDangerZone
            application={{
              id: application.id,
              name: application.name,
              status: application.status ?? 'active',
              type: application.type ?? 'bookmark',
            }}
            assignmentCount={assignments ? assignments.length : null}
            onRetired={reloadApplications}
          />
        </div>
      )}
    </>
  );
}
