import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  Alert,
  Button,
  Meter,
  Metric,
  MetricRow,
  Panel,
  ReasonDialog,
  Select,
  SkeletonRows,
  Table,
  useToast,
} from '@syntra/ui';
import { api, ApiError, problemMessage } from '../../session/api.js';
import { localDay } from '../../local-day.js';
import { useApiResource } from './hooks.js';
import { PageHeader } from './PageHeader.js';
import { CampaignState } from './GovernCampaignsTab.js';
import { formatNow } from '../../i18n/format-now.js';

interface Signal {
  personId: string;
  itemsAssigned: number;
  itemsDecided: number;
  certifiedShare: number;
  medianIntervalMs: number;
  bulkShare: number;
  largestBurst: number;
  largestBurstMs: number;
  neverOpenedShare: number;
}

interface CampaignDetail {
  campaign: {
    id: string;
    name: string;
    status: string;
    dueAt: string;
    originalDueAt: string;
    snapshotId: string;
  };
  counts: {
    total: number;
    certified: number;
    revoked: number;
    requiresChange: number;
    moot: number;
    undecided: number;
    blocked: number;
  };
  coverage: { percent: number | null; denominator: number; statement: string };
  signals: Signal[];
}

export function GovernCampaignDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data, error, loading, reload } = useApiResource<CampaignDetail>(
    id === undefined ? null : `/api/admin/govern/campaigns/${id}`,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [rebaseTo, setRebaseTo] = useState('');
  const [started, setStarted] = useState<string | null>(null);
  const [extending, setExtending] = useState(false);
  const toast = useToast();

  const { data: snapshotList } = useApiResource<{
    snapshots: { id: string; asOf: string; status: string }[];
  }>('/api/admin/govern/snapshots?limit=25');

  const act = (path: string, body: unknown, onDone: (result: unknown) => void) =>
    void api(path, { method: 'POST', body: JSON.stringify(body) })
      .then((result) => {
        setActionError(null);
        onDone(result);
        reload();
      })
      .catch((cause: unknown) =>
        setActionError(
          cause instanceof ApiError
            ? (cause.problem.detail ?? cause.problem.title)
            : 'Action failed.',
        ),
      );

  return (
    <>
      <PageHeader
        title={data?.campaign.name ?? 'Access review'}
        status={data ? <CampaignState status={data.campaign.status} /> : undefined}
      />

      {error !== null && <Alert tone="danger">{error}</Alert>}
      {actionError !== null && <Alert tone="danger">{actionError}</Alert>}
      {started !== null && <Alert tone="info">{started}</Alert>}
      {!data && loading && <SkeletonRows rows={6} cols={4} />}

      {data !== null && (
        <div className="mt-6 space-y-6">
          <Panel title="Progress">
            <div className="space-y-5 p-4">
              {/* THE PERCENTAGE NEVER APPEARS ALONE, and it names its own
                  denominator inline. `(decided + moot) / total` is the
                  definition, printed rather than assumed: a reader who does not
                  know whether mooted items count is a reader who cannot use the
                  number.

                  Now drawn as well as printed. A reviewer scanning for "is
                  this review nearly done" was being asked to parse a sentence
                  to find out; the bar answers it before the sentence is
                  read, and the sentence still carries the definition that
                  makes the figure mean anything. */}
              {data.coverage.percent === null ? (
                <p className="text-muted">Not yet closed.</p>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <span className="text-xl font-semibold tabular-nums text-ink">
                      {data.coverage.percent}% covered
                    </span>
                    <span className="text-sm text-muted">
                      of {data.coverage.denominator} items · {data.coverage.statement}
                    </span>
                  </div>
                  <Meter
                    percent={data.coverage.percent}
                    label={`covered of ${data.coverage.denominator} items`}
                  />
                </div>
              )}

              {/* Was a comma-separated sentence: "12 certified, 3 revoked, 1
                  require a change somewhere else, 0 moot, 4 undecided." Five
                  governance outcomes with nothing to tell them apart, on the
                  screen somebody opens specifically to find out where a review
                  stands. Nobody scans a sentence. */}
              <MetricRow>
                <Metric label="Certified" value={data.counts.certified} tone="success" />
                <Metric label="Revoked" value={data.counts.revoked} tone="primary" />
                <Metric
                  label="Sent for remediation"
                  value={data.counts.requiresChange}
                  quietWhenZero
                />
                <Metric
                  label="Access already gone"
                  value={data.counts.moot}
                />
                <Metric
                  label="Undecided"
                  value={data.counts.undecided}
                  tone="warning"
                  quietWhenZero
                />
              </MetricRow>

              {data.counts.blocked > 0 && (
                <Alert tone="warning">
                  {data.counts.blocked} item(s) have no reviewer.
                </Alert>
              )}
            </div>
          </Panel>

          <Panel title="Actions">
            <div className="flex flex-wrap items-end gap-2 p-4">
              {/* A campaign is created as a DRAFT and generates nothing until
                  it is started: `startCampaign` is what writes the items,
                  resolves the reviewers and sends the mail. Until this button
                  existed, every campaign the API could create sat as a draft
                  forever. */}
              {data.campaign.status === 'draft' && (
                <Button
                  variant="primary"
                  onClick={() =>
                    act(
                      `/api/admin/govern/campaigns/${data.campaign.id}/start`,
                      {},
                      (result) => {
                        const outcome = result as {
                          itemCount: number;
                          blockedCount: number;
                        };
                        setStarted(
                          `${outcome.itemCount} item(s) generated` +
                            (outcome.blockedCount === 0
                              ? '.'
                              : `; ${outcome.blockedCount} have no reviewer.`),
                        );
                      },
                    )
                  }
                >
                  Start review
                </Button>
              )}

              {/* Section 8 rule 2: a campaign whose snapshot has aged past
                  `maxSnapshotAgeDays` must be re-based before its revocations
                  can execute, and the guard refuses outright otherwise. The
                  endpoint existed; nothing could call it, so a campaign that
                  aged out was permanently unexecutable. */}
              <Select
                label="Re-base onto"
                value={rebaseTo}
                onChange={setRebaseTo}
                options={[
                  { value: '', label: 'Choose a snapshot…' },
                  ...(snapshotList?.snapshots ?? []).map((snapshot) => ({
                    value: snapshot.id,
                    label: formatNow().dateTime(snapshot.asOf),
                  })),
                ]}
              />
              <Button
                variant="secondary"
                disabled={rebaseTo === ''}
                onClick={() =>
                  act(
                    `/api/admin/govern/campaigns/${data.campaign.id}/rebase`,
                    { snapshotId: rebaseTo },
                    (result) => {
                      const outcome = result as { reopened: number; kept: number };
                      setStarted(
                        `${outcome.reopened} item(s) re-opened, ${outcome.kept} kept.`,
                      );
                    },
                  )
                }
              >
                Re-base
              </Button>

              <Button
                variant="secondary"
                onClick={() => setExtending(true)}
              >
                Extend due date
              </Button>
              <ReasonDialog
                open={extending}
                onClose={() => setExtending(false)}
                title="Extend due date"
                subject={`${data.campaign.name}, due ${formatNow().day(data.campaign.dueAt)}`}
                date={{ label: 'New due date', required: true, min: localDay(new Date(), 1) }}
                confirmLabel="Extend"
                errorText={(cause) => problemMessage(cause, 'Due date not changed.')}
                onSubmit={async ({ date }) => {
                  await api(`/api/admin/govern/campaigns/${data.campaign.id}/extend`, {
                    method: 'POST',
                    body: JSON.stringify({ dueAt: date }),
                  });
                  setActionError(null);
                  toast({ title: 'Due date extended' });
                  reload();
                }}
              />
              <Button
                variant="secondary"
                onClick={() =>
                  act(
                    `/api/admin/govern/campaigns/${data.campaign.id}/revocations`,
                    {},
                    (result) => setBatchId((result as { batchId: string }).batchId),
                  )
                }
              >
                Compute revocations
              </Button>
              {batchId !== null && (
                <Link className="link" to={`/admin/govern/batches/${batchId}`}>
                  Open batch
                </Link>
              )}
            </div>
          </Panel>

          {/* "Signals", not "quality" or "violations": a fast, thorough
              reviewer of a small stable team looks identical to a
              rubber-stamper on these aggregates. */}
          <Panel title="Reviewer signals">
            <div className="p-4">
              {data.signals.length === 0 ? (
                <p className="text-muted">No signals until the review closes</p>
              ) : (
                <div><Table>
                  <thead>
                    <tr>
                      <th>Reviewer</th>
                      <th>Decided</th>
                      <th>Share certified</th>
                      <th>Median time on an item</th>
                      <th>Share in bulk</th>
                      <th>Longest run of consecutive decisions</th>
                      <th>Never opened the detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.signals.map((s) => (
                      <tr key={s.personId}>
                        <td>{s.personId}</td>
                        <td>
                          {s.itemsDecided} of {s.itemsAssigned}
                        </td>
                        <td>{Math.round(s.certifiedShare * 100)}%</td>
                        <td>{Math.round(s.medianIntervalMs / 1000)}s</td>
                        <td>{Math.round(s.bulkShare * 100)}%</td>
                        <td>
                          {s.largestBurst} in {Math.round(s.largestBurstMs / 1000)}s
                        </td>
                        <td>{Math.round(s.neverOpenedShare * 100)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </Table></div>
              )}
            </div>
          </Panel>

          <p className="text-muted">
            Due{' '}
            {formatNow().day(data.campaign.dueAt)}
            {data.campaign.dueAt !== data.campaign.originalDueAt &&
              `, extended from ${formatNow().day(data.campaign.originalDueAt)}`}
            .
          </p>
        </div>
      )}
    </>
  );
}
