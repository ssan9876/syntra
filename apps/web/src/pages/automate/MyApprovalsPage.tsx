import { useState } from 'react';
import { Alert, Button, Empty, Field, Pager, Panel, SkeletonRows, useToast } from '@syntra/ui';
import { AppShell } from '../../components/AppShell.js';
import { ApiError, api } from '../../session/api.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { when } from './status.js';
import { useT } from '../../i18n/LocaleProvider.js';
import {
  DurationInput,
  EMPTY_DURATION,
  formatDuration,
  toMinutes,
  type DurationValue,
} from './DurationInput.js';

interface Approval {
  id: string;
  requestId: string;
  sequence: number;
  openedAt: string | null;
  request: {
    id: string;
    subjectPersonId: string;
    justification: string | null;
    requestedDurationMinutes: number | null;
    product: { name: string } | null;
    items: { resourceType: string; resourceId: string }[];
  };
}

export function MyApprovalsPage() {
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useApiResource<{
    approvals: Approval[];
    total?: number;
    pageSize?: number;
  }>(`/api/portal/automate/approvals?page=${page}`);
  const [comments, setComments] = useState<Record<string, string>>({});
  const [shorten, setShorten] = useState<Record<string, DurationValue>>({});
  const t = useT();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();

  const decide = async (approval: Approval, decision: 'approve' | 'reject') => {
    const comment = comments[approval.id] ?? '';
    if (decision === 'reject' && comment.trim() === '') {
      // The server refuses this too. Saying so here saves a round trip and a
      // second press of the button.
      setProblem('Add a comment to refuse. The requester sees it.');
      return;
    }
    setBusy(approval.id);
    setProblem(null);
    try {
      await api(`/api/portal/automate/approvals/${approval.requestId}/decide`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          comment: comment.trim() === '' ? null : comment,
          shortenedToMinutes: toMinutes(shorten[approval.id] ?? EMPTY_DURATION),
        }),
      });
      toast({ title: decision === 'approve' ? 'Request approved' : 'Request refused' });
      reload();
    } catch (cause) {
      setProblem(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'The decision was not saved. Try again.',
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-3xl px-6 py-8">
        <h1 className="text-lg font-semibold text-ink">Waiting for me</h1>
        {error && <Alert tone="danger">{error}</Alert>}
        {problem && <Alert tone="warning">{problem}</Alert>}

        <div className="mt-6 space-y-6">
          {!data && loading && (
            <Panel>
              <SkeletonRows rows={3} cols={3} />
            </Panel>
          )}
          {data && (data.approvals ?? []).length === 0 && (
            <Empty title="No approvals waiting" />
          )}
          {data &&
            (data.approvals ?? []).map((approval) => (
              <Panel
                key={approval.id}
                title={approval.request.product?.name ?? 'Requested access'}
              >
                <div className="space-y-3 p-4">
                  {/* Who it is for and how long it has waited. This was the
                      panel's `description`, which read as a caption; both are
                      facts an approver decides on, and the waiting time is the
                      one that decides which of five to open first. */}
                  <dl className="flex flex-wrap gap-x-8 gap-y-1">
                    <div>
                      <dt className="text-sm font-medium text-muted">For</dt>
                      <dd className="font-medium text-ink">
                        {approval.request.subjectPersonId}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-muted">Waiting since</dt>
                      <dd className="font-medium text-ink tabular-nums">
                        {when(approval.openedAt)}
                      </dd>
                    </div>
                  </dl>
                  <p className="text-ink">{approval.request.justification}</p>
                  <p className="text-sm text-muted">
                    Grants:{' '}
                    {approval.request.items.map((i) => i.resourceId).join(', ')}
                  </p>
                  {approval.request.requestedDurationMinutes !== null && (
                    <DurationInput
                      label={t('approvals.shorten_to', {
                        duration: formatDuration(t, approval.request.requestedDurationMinutes),
                      })}
                      value={shorten[approval.id] ?? EMPTY_DURATION}
                      onChange={(value) =>
                        setShorten({ ...shorten, [approval.id]: value })
                      }
                    />
                  )}
                  <Field
                    label="Comment"
                    value={comments[approval.id] ?? ''}
                    onChange={(value) =>
                      setComments({ ...comments, [approval.id]: value })
                    }
                  />
                  <div className="flex gap-2">
                    <Button
                      variant="primary"
                      loading={busy === approval.id}
                      onClick={() => decide(approval, 'approve')}
                    >
                      Approve
                    </Button>
                    <Button
                      loading={busy === approval.id}
                      onClick={() => decide(approval, 'reject')}
                    >
                      Refuse
                    </Button>
                  </div>
                </div>
              </Panel>
            ))}
          {data && (data.total ?? 0) > (data.pageSize ?? Infinity) && (
            <Pager page={page} pageSize={data.pageSize!} total={data.total!} onPage={setPage} />
          )}
        </div>
      </div>
    </AppShell>
  );
}
