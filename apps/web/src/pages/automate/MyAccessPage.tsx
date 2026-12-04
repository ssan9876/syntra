import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Alert,
  Button,
  buttonClasses,
  Empty,
  Pager,
  Panel,
  SkeletonRows,
  StateBadge,
  useToast,
} from '@syntra/ui';
import { AppShell } from '../../components/AppShell.js';
import { ApiError, api } from '../../session/api.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { GRANT_LABEL, GRANT_STATE, grantEnd, when } from './status.js';
import { useT } from '../../i18n/LocaleProvider.js';
import { timeLeft } from './DurationInput.js';

interface GrantRow {
  id: string;
  resourceType: string;
  resourceId: string;
  productId: string | null;
  status: string;
  startsAt: string;
  endsAt: string | null;
  needsReview: boolean;
  reviewReason: string | null;
}

const LIVE = ['scheduled', 'pending', 'active'];
/** Conferring access now, so a countdown means something. */
const IN_FORCE = ['pending', 'active'];

export function MyAccessPage() {
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useApiResource<{
    grants: GrantRow[];
    total?: number;
    pageSize?: number;
  }>(`/api/portal/automate/grants?page=${page}`);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const t = useT();
  // Redrawn each minute, so "12 minutes left" counts down on an open page.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const handBack = async (grantId: string) => {
    setBusy(grantId);
    setProblem(null);
    try {
      await api(`/api/portal/automate/grants/${grantId}/hand-back`, {
        method: 'POST',
      });
      toast({ title: 'Access handed back' });
      reload();
    } catch (cause) {
      setProblem(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'Access was not handed back. Try again.',
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-4xl px-6 py-8">
        <h1 className="text-lg font-semibold text-ink">My access</h1>
        <p className="mt-1 text-muted">Requested access only. Access from your role is not listed.</p>
        {error && <Alert tone="danger">{error}</Alert>}
        {problem && <Alert tone="warning">{problem}</Alert>}

        <div className="mt-6">
          <Panel>
            {!data && loading && <SkeletonRows rows={4} cols={4} />}
            {data && (data.grants ?? []).length === 0 && (
              <div className="p-6">
                <Empty
                  title="No requested access"
                  action={
                    <Link to="/catalog" className={buttonClasses('primary')}>
                      Browse the catalog
                    </Link>
                  }
                />
              </div>
            )}
            {data && (data.grants ?? []).length > 0 && (
              <ul className="divide-y divide-border-subtle">
                {(data.grants ?? []).map((grant) => (
                  <li
                    key={grant.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  >
                    <div>
                      <p className="font-medium text-ink">{grant.resourceId}</p>
                      <p className="text-sm text-muted">
                        From {when(grant.startsAt)}
                        {grant.endsAt === null
                          ? ', with no end date'
                          : ` until ${grantEnd(grant.startsAt, grant.endsAt)}`}
                      </p>
                      {IN_FORCE.includes(grant.status) && grant.endsAt !== null && (
                        <p className="text-sm font-medium text-ink">
                          {timeLeft(t, new Date(grant.endsAt), now)}
                        </p>
                      )}
                      {grant.needsReview && (
                        <p className="text-sm text-warning">
                          Flagged for review: {grant.reviewReason}. Still active.
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <StateBadge state={GRANT_STATE[grant.status] ?? 'setup'}>
                        {GRANT_LABEL[grant.status] ?? grant.status}
                      </StateBadge>
                      {LIVE.includes(grant.status) &&
                        grant.endsAt !== null &&
                        grant.productId && (
                          // `?replaces=` is what makes this an EXTENSION rather
                          // than a second parallel grant. Without it the form
                          // submitted an ordinary request, `replacesGrantId`
                          // stayed null, and an approval left two live rows for
                          // the same resource with two expiry dates --
                          // `fulfil.ts`'s replacement path, which ends the old
                          // grant when the new one lands, was never reached.
                          <Link to={`/catalog/${grant.productId}?replaces=${grant.id}`}>
                            <Button size="sm">Extend</Button>
                          </Link>
                        )}
                      {LIVE.includes(grant.status) && (
                        <Button
                          size="sm"
                          loading={busy === grant.id}
                          onClick={() => handBack(grant.id)}
                        >
                          Hand it back
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          {data && (data.total ?? 0) > (data.pageSize ?? Infinity) && (
            <Pager page={page} pageSize={data.pageSize!} total={data.total!} onPage={setPage} />
          )}
        </div>
      </div>
    </AppShell>
  );
}
