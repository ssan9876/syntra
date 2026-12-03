import { useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  Alert,
  Button,
  Dialog,
  Metric,
  MetricRow,
  Panel,
  ReasonDialog,
  SkeletonRows,
  Status,
  Table,
  useToast,
} from '@syntra/ui';
import { api, problemMessage } from '../../session/api.js';
import { useApiResource } from './hooks.js';
import { PageHeader } from './PageHeader.js';
import { ActionState, RunState } from './run-states.js';
import { counted } from '../../i18n/english-plural.js';

interface Dispatch {
  id: string;
  route: string;
  status: string;
  message: string | null;
  sequence: number;
  holdingDescriptor: {
    subjectKey?: string;
    resourceName?: string;
    explanation?: string;
    notRemoved?: string[];
  };
}

interface BatchResponse {
  batch: {
    id: string;
    status: string;
    requiresConfirmation: boolean;
    blockedReason: string | null;
    proposedCount: number;
    requiresChangeCount: number;
    dispatchedCount: number;
    failedCount: number;
  };
  dispatches: Dispatch[];
  withheldOutOfScope: number;
}

/**
 * What each route DOES, in a sentence.
 *
 * The route name is the vocabulary this subsystem is built on, and a screen
 * that prints `requires_change_directory_source` at somebody about to press an
 * irreversible button has told them nothing.
 */
const ROUTE_LABEL: Record<string, string> = {
  automate_grant: 'Ends the grant',
  revocation_order: 'Removes it at the target',
  requires_change_rule: 'Cannot be removed: a rule grants it',
  requires_change_role: 'Cannot be removed: a Syntra role',
  requires_change_directory_source: 'Cannot be removed: a directory source owns it',
  requires_change_direct_assignment: 'Cannot be removed: assigned by hand in Syntra',
  requires_change_account: 'Cannot be removed: an account, not an entitlement',
  requires_change_syntra_user: 'Cannot be removed: a Syntra login',
};

const DISPATCHABLE = ['automate_grant', 'revocation_order'];

export function GovernBatchPage() {
  const { id } = useParams<{ id: string }>();
  const { data, error, loading, reload } = useApiResource<BatchResponse>(
    id === undefined ? null : `/api/admin/govern/batches/${id}`,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [skipping, setSkipping] = useState<Dispatch | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const toast = useToast();

  const rows = data?.dispatches ?? [];
  const dispatchable = rows.filter((d) => DISPATCHABLE.includes(d.route));
  // By ROUTE, not by status. Every row is `proposed` at compute time — the
  // route is what distinguishes a removal from a change request, and it is what
  // `confirmRevocationBatch` switches on.
  const requiresChange = rows.filter((d) => !DISPATCHABLE.includes(d.route));
  const blocked = data?.batch.status === 'blocked';
  const finished =
    data !== null &&
    ['applied', 'partially_applied', 'superseded'].includes(data.batch.status);

  return (
    <>
      <PageHeader
        title="Revocations"
        status={data ? <RunState status={data.batch.status} /> : undefined}
      />

      {error !== null && <Alert tone="danger">{error}</Alert>}
      {actionError !== null && <Alert tone="danger">{actionError}</Alert>}
      {data === null && loading && <SkeletonRows rows={6} cols={4} />}

      {/* A blocked batch LEADS with why and the numbers — above the rows, the
          same screen shape as Directory Sync's blocked run and Provision's
          blocked plan, because an administrator should not have to learn a
          third one. */}
      {blocked && (
        <Alert tone="danger" title="Blocked">
          {data?.batch.blockedReason}
        </Alert>
      )}
      {data?.batch.requiresConfirmation === true && !blocked && (
        <Alert tone="warning" title="Needs confirmation">
          {data.batch.blockedReason}
        </Alert>
      )}
      {data !== null && data.withheldOutOfScope > 0 && (
        <Alert tone="info">
          {data.withheldOutOfScope} rows outside your org unit are hidden.
        </Alert>
      )}

      {data !== null && (
        <div className="mt-6 space-y-6">
          {/* The one sentence on this screen that is not describable by what
              is under it. A revocation batch is the last moment before access
              is actually taken away, and until it is dispatched NOTHING has
              happened — which is invisible, because the page looks identical
              either side of the button.

              Gated on `!finished` ALONE. It first also required a dispatchable
              row, which was wrong twice over: it was a PageHeader description,
              so it spoke for the whole screen, and a batch whose every
              decision requires a change somewhere else still has not
              happened yet.

              It was a Panel `description`, so it read as a caption on a table
              and was deleted with the rest of the prose. Restored as state:
              shown while it is TRUE, and gone the moment it stops being. */}
          {!finished && (
            <Alert tone="warning">Not dispatched. No access has been removed yet.</Alert>
          )}

          <Panel title={`${dispatchable.length} removals to dispatch`}>
            <Table stickyHeader label="Removals">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Resource</th>
                  <th scope="col">What happens</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {dispatchable.map((d) => (
                  <tr key={d.id}>
                    <td>{d.holdingDescriptor.subjectKey ?? 'a subject'}</td>
                    <td>
                      {d.holdingDescriptor.resourceName ?? 'this holding'}
                    </td>
                    <td>
                      <Status tone="primary">{ROUTE_LABEL[d.route] ?? d.route}</Status>
                    </td>
                    <td className="text-right">
                      {d.status === 'proposed' && !finished ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setSkipping(d)}
                        >
                          Skip
                        </Button>
                      ) : (
                        <ActionState status={d.status} />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Panel>

          {/* Its own panel. These are NOT revocations, this screen does not call
              them one, and the campaign's revoked total never includes them. */}
          {requiresChange.length > 0 && (
            <Panel
              // The title carries "not removed": everything else here is a
              // removal, and a reader who skims would otherwise leave
              // believing these had been dealt with.
              title={`${requiresChange.length} not removed: need a change elsewhere`}
            >
              <ul className="divide-y divide-border-subtle">
                {requiresChange.map((d) => (
                  <li key={d.id} className="p-4">
                    <p className="font-medium text-ink">
                      {d.holdingDescriptor.subjectKey ?? 'a subject'} &mdash;{' '}
                      {d.holdingDescriptor.resourceName ?? 'this holding'}
                    </p>
                    <p className="text-muted">
                      {d.holdingDescriptor.explanation ?? ROUTE_LABEL[d.route] ?? d.route}
                    </p>
                    {(d.holdingDescriptor.notRemoved ?? []).length > 0 && (
                      // The partial-removal trap, named. A reader who is not
                      // told which attributions survive reads "removed".
                      <p className="text-muted">
                        Not removed: {(d.holdingDescriptor.notRemoved ?? []).join(', ')}.
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          {!finished && (
            <Button
              variant="danger"
              disabled={blocked}
              onClick={() => {
                setDispatchError(null);
                setConfirming(true);
              }}
            >
              Confirm and dispatch
            </Button>
          )}

          <Dialog
            open={confirming}
            onClose={() => {
              if (!dispatching) setConfirming(false);
            }}
            title={`Dispatch ${counted(dispatchable.length, 'removal', 'removals')}?`}
            actions={
              <>
                <Button
                  variant="secondary"
                  disabled={dispatching}
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </Button>
                <Button
                  variant="danger"
                  loading={dispatching}
                  onClick={() => {
                    setDispatching(true);
                    setDispatchError(null);
                    // `confirmed: true` is sent EXPLICITLY. The field is
                    // required by the body schema and is never defaulted:
                    // §13's second axis is a confirmation made on purpose.
                    api(`/api/admin/govern/batches/${data.batch.id}/confirm`, {
                      method: 'POST',
                      body: JSON.stringify({ confirmed: true }),
                    })
                      .then(() => {
                        setActionError(null);
                        setConfirming(false);
                        toast({ title: 'Batch dispatched' });
                        reload();
                      })
                      .catch((cause: unknown) =>
                        setDispatchError(problemMessage(cause, 'Batch not dispatched.')),
                      )
                      .finally(() => setDispatching(false));
                  }}
                >
                  Dispatch
                </Button>
              </>
            }
          >
            <p>Access is removed at each target. This cannot be undone.</p>
            {dispatchError && (
              <div className="mt-3">
                <Alert tone="danger">{dispatchError}</Alert>
              </div>
            )}
          </Dialog>

          <ReasonDialog
            open={skipping !== null}
            onClose={() => setSkipping(null)}
            title="Skip row"
            subject={
              skipping &&
              `${skipping.holdingDescriptor.subjectKey ?? 'Unknown person'}: ${skipping.holdingDescriptor.resourceName ?? 'this holding'}`
            }
            label="Reason for skipping"
            confirmLabel="Skip"
            errorText={(cause) => problemMessage(cause, 'Row not skipped.')}
            onSubmit={async ({ reason }) => {
              if (!skipping) return;
              await api(`/api/admin/govern/dispatches/${skipping.id}/skip`, {
                method: 'POST',
                body: JSON.stringify({ reason }),
              });
              setActionError(null);
              toast({ title: 'Row skipped' });
              reload();
            }}
          />

          {finished && (
            <Panel title={`Batch ${data.batch.status.replace(/_/g, ' ')}`} bodyClassName="p-4">
              <MetricRow>
                <Metric label="Dispatched" value={data.batch.dispatchedCount} />
                <Metric
                  label="Need a change elsewhere"
                  value={data.batch.requiresChangeCount}
                  quietWhenZero
                />
                <Metric
                  label="Failed"
                  value={data.batch.failedCount}
                  tone="danger"
                  quietWhenZero
                />
              </MetricRow>
            </Panel>
          )}
        </div>
      )}
    </>
  );
}
