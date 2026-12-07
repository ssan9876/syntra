import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, Field, FormActions, Panel, SkeletonRows, Status, useToast, type ComboOption } from '@syntra/ui';
import { GroupPicker } from './PickerNote.js';
import { draftKey } from './DraftState.js';
import { api, problemMessage } from '../../session/api.js';
import { useConsoleT } from '../../i18n/console/index.js';

/** One row of `GET /api/admin/upstreams/:id/group-mappings`. */
interface Mapping {
  id: string;
  value: string;
  groupId: string;
  groupName: string;
  groupStatus: string;
}

interface Row {
  value: string;
  group: ComboOption | null;
}

const rowsOf = (mappings: Mapping[]): Row[] =>
  mappings.map((m) => ({ value: m.value, group: { value: m.groupId, label: m.groupName } }));

/** What is compared and sent: the value and the group id, nothing on screen only. */
const keyOf = (rows: Row[]) => draftKey(rows.map((r) => [r.value.trim(), r.group?.value ?? null]));

/**
 * Which group an upstream asserts stands for which Syntra group. Saved as a
 * whole set; a group no longer mapped loses the memberships this provider
 * gave at once.
 */
export function UpstreamGroupMappings({
  upstreamId,
  groupsAttribute,
  mayManage,
  onDirtyChange,
  onSaved,
}: {
  upstreamId: string;
  /** The saved one: a mapping matches nothing while it is empty. */
  groupsAttribute: string | null;
  mayManage: boolean;
  onDirtyChange(dirty: boolean): void;
  onSaved(): void;
}) {
  const t = useConsoleT();
  const toast = useToast();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [baseline, setBaseline] = useState(() => keyOf([]));
  const [loadFailed, setLoadFailed] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const adopt = (mappings: Mapping[]) => {
    const next = rowsOf(mappings);
    setRows(next);
    setBaseline(keyOf(next));
  };

  useEffect(() => {
    api<{ mappings: Mapping[] }>(`/api/admin/upstreams/${upstreamId}/group-mappings`).then(
      (body) => adopt(body.mappings),
      (cause: unknown) => setLoadFailed(problemMessage(cause, t('upstreams.mappings_load_failed'))),
    );
    // `t` is stable per language; the list is read once per provider.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [upstreamId]);

  const dirty = rows !== null && keyOf(rows) !== baseline;
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const update = (index: number, change: Partial<Row>) =>
    setRows((current) => current?.map((row, i) => (i === index ? { ...row, ...change } : row)) ?? null);

  async function save() {
    if (!rows) return;
    setProblem(null);
    if (rows.some((row) => row.value.trim() === '' || row.group === null)) {
      setProblem(t('upstreams.mapping_incomplete'));
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ mappings: Mapping[]; membershipsRemoved: number }>(
        `/api/admin/upstreams/${upstreamId}/group-mappings`,
        {
          method: 'PUT',
          body: JSON.stringify({
            mappings: rows.map((row) => ({ value: row.value.trim(), groupId: row.group!.value })),
          }),
        },
      );
      adopt(result.mappings);
      toast({
        tone: 'success',
        title:
          result.membershipsRemoved > 0
            ? t.plural('upstreams.mappings_removed', result.membershipsRemoved)
            : t('upstreams.mappings_saved'),
      });
      if (result.membershipsRemoved > 0) onSaved();
    } catch (cause) {
      setProblem(problemMessage(cause, t('upstreams.mappings_not_saved')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('upstreams.mappings_title')} bodyClassName="p-4 space-y-4">
      {loadFailed && <Alert tone="danger">{loadFailed}</Alert>}
      {!loadFailed && rows === null && <SkeletonRows rows={2} />}
      {rows !== null && (
        <>
          {!groupsAttribute && <Alert tone="warning">{t('upstreams.mappings_no_attribute')}</Alert>}
          {problem && <Alert tone="danger">{problem}</Alert>}
          {rows.length === 0 && <p className="text-sm text-muted">{t('upstreams.mappings_empty')}</p>}
          {rows.map((row, index) => (
            <div key={index} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <Field
                name={`mapping-value-${index}`}
                label={t('upstreams.mapping_value')}
                value={row.value}
                onChange={(value) => update(index, { value })}
                readOnly={!mayManage}
                spellCheck={false}
                autoComplete="off"
              />
              {mayManage ? (
                <GroupPicker
                  name={`mapping-group-${index}`}
                  label={t('upstreams.mapping_group')}
                  value={row.group}
                  onChange={(group) => update(index, { group })}
                  activeOnly
                />
              ) : (
                <div className="text-sm">
                  <span className="block font-medium text-ink">{t('upstreams.mapping_group')}</span>
                  {row.group && (
                    <Link
                      to={`/admin/groups/${row.group.value}`}
                      className="underline-offset-2 hover:underline"
                    >
                      {row.group.label}
                    </Link>
                  )}
                </div>
              )}
              {mayManage && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setRows((current) => current?.filter((_, i) => i !== index) ?? null)}
                >
                  {t('upstreams.mapping_remove', { value: row.value || '…' })}
                </Button>
              )}
            </div>
          ))}
          {mayManage && (
            <FormActions
              status={
                dirty ? (
                  <Status tone="neutral" glyph="dot">
                    {t('upstreams.unsaved')}
                  </Status>
                ) : undefined
              }
            >
              <Button
                variant="secondary"
                onClick={() => setRows((current) => [...(current ?? []), { value: '', group: null }])}
              >
                {t('upstreams.mapping_add')}
              </Button>
              <Button variant="primary" loading={busy} disabled={!dirty} onClick={() => void save()}>
                {t('upstreams.mappings_save')}
              </Button>
            </FormActions>
          )}
        </>
      )}
    </Panel>
  );
}
