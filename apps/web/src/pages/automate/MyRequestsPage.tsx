import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, buttonClasses, Empty, Pager, Panel, SkeletonRows, StateBadge } from '@syntra/ui';
import { AppShell } from '../../components/AppShell.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { REQUEST_LABEL, REQUEST_STATE, when } from './status.js';

interface RequestRow {
  id: string;
  status: string;
  statusReason: string | null;
  submittedAt: string;
  product: { name: string } | null;
}

export function MyRequestsPage() {
  const [page, setPage] = useState(1);
  const { data, error } = useApiResource<{ requests: RequestRow[]; total?: number; pageSize?: number }>(
    `/api/portal/automate/requests?page=${page}`,
  );

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-4xl px-6 py-8">
        <h1 className="text-lg font-semibold text-ink">My requests</h1>
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="mt-6">
          <Panel>
            {!data && !error && <SkeletonRows rows={4} cols={3} />}
            {data && (data.requests ?? []).length === 0 && (
              <div className="p-6">
                <Empty
                  title="No requests yet"
                  action={
                    <Link to="/catalog" className={buttonClasses('primary')}>
                      Browse the catalog
                    </Link>
                  }
                />
              </div>
            )}
            {data && (data.requests ?? []).length > 0 && (
              <ul className="divide-y divide-border-subtle">
                {(data.requests ?? []).map((row) => (
                  <li
                    key={row.id}
                    className="flex items-center justify-between gap-4 px-4 py-3"
                  >
                    <div>
                      <Link
                        to={`/requests/${row.id}`}
                        className="font-medium text-ink hover:text-primary"
                      >
                        {row.product?.name ?? 'Requested access'}
                      </Link>
                      <p className="text-sm text-muted">
                        Asked on {when(row.submittedAt)}
                      </p>
                      {row.statusReason && (
                        <p className="text-sm text-muted">{row.statusReason}</p>
                      )}
                    </div>
                    <StateBadge state={REQUEST_STATE[row.status] ?? 'setup'}>
                      {REQUEST_LABEL[row.status] ?? row.status}
                    </StateBadge>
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
