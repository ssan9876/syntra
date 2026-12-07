import { Link, useParams } from 'react-router-dom';
import { Alert, Empty, Panel, SkeletonRows, Status } from '@syntra/ui';
import { useApiResource } from './hooks.js';
import { PageHeader } from './PageHeader.js';
import { Adoption } from './PersonAccessAdoption.js';
import { Placement } from './PersonAccessPlacement.js';
import { LoginInfo } from './PersonAccessLoginInfo.js';
import { LeaveOut } from './PersonAccessExclusion.js';
import {
  HoldingsTable,
  InheritedTable,
  accountStatus,
  type Access,
} from './PersonAccessEntitlements.js';

export function PersonAccessPage() {
  const { id } = useParams<{ id: string }>();
  const { data, error, loading, reload } = useApiResource<Access>(
    `/api/admin/persons/${id}/access`,
  );
  const exclusions = data?.exclusions ?? [];
  const exclusionFor = (targetSystemId: string) =>
    exclusions.find((e) => e.targetSystemId === targetSystemId) ?? null;
  // Left out of a target where they hold no account: still said, because
  // "why has this person no account there" is the question.
  const withoutAccount = exclusions.filter(
    (e) => !(data?.accounts ?? []).some((a) => a.targetSystemId === e.targetSystemId),
  );

  return (
    <>
      <PageHeader
        title="Access explained"
      />

      <div className="space-y-6">
        {error && <Alert tone="danger">{error}</Alert>}

        {!error && loading && (
          <Panel>
            <SkeletonRows rows={6} cols={4} />
          </Panel>
        )}

        {!error && !loading && data && data.accounts.length === 0 && withoutAccount.length === 0 && (
          <Panel>
            <div className="p-6">
              {/* Not the same statement as "no such person", which the API
                  answers with a 404 for exactly this reason. */}
              <Empty title="No target accounts" />
            </div>
          </Panel>
        )}

        {!error &&
          !loading &&
          data?.accounts.map((account) => (
            <Panel
              key={account.targetSystemId}
              title={account.targetName}
              actions={(() => {
                const state = accountStatus(account.status);
                return (
                  <span title={state.title}>
                    <Status tone={state.tone}>{state.label}</Status>
                  </span>
                );
              })()}
            >
              {/*
                The account's own name at the target. It rode in on the
                panel's `description`, which made an identifier look like a
                sentence about the panel — the third place in this console
                where that prop was carrying data rather than prose, and the
                reason it was removed rather than merely emptied.

                Monospaced and selectable, like every other identifier here:
                somebody reading this screen is usually about to paste it
                into a directory tool.
              */}
              <div className="border-b border-border-subtle px-4 py-2.5">
                <span className="text-sm font-medium text-muted">Account</span>{' '}
                <code className="font-mono text-sm text-ink">
                  {account.correlationKey}
                </code>
              </div>
              {/*
                Where the account SITS, above what it holds. They are different
                questions and the placement is the one somebody arriving from
                a reorg came here for.
              */}
              <Placement
                personId={id!}
                targetSystemId={account.targetSystemId}
                targetName={account.targetName}
              />
              {/*
                The way out of a conflict, and only then. `conflict` is the one
                account status no run clears, so without this the screen shows a
                dead end and no way past it.
              */}
              {account.status === 'conflict' && (
                <Adoption
                  personId={id!}
                  targetSystemId={account.targetSystemId}
                  correlationKey={account.correlationKey}
                />
              )}
              {/*
                The account's sign-in link: what was sent, and a way to send
                another. Renders nothing for somebody who may not read it.
              */}
              <LoginInfo personId={id!} targetSystemId={account.targetSystemId} />
              <LeaveOut
                personId={id!}
                targetSystemId={account.targetSystemId}
                targetName={account.targetName}
                exclusion={exclusionFor(account.targetSystemId)}
                onChanged={reload}
              />
              {account.entitlements.length === 0 ? (
                <div className="p-4 text-muted">No entitlements</div>
              ) : (
                <HoldingsTable holdings={account.entitlements} />
              )}
              {account.inherited !== undefined && account.inherited.length > 0 && (
                <InheritedTable inherited={account.inherited} />
              )}
            </Panel>
          ))}

        {!error &&
          !loading &&
          withoutAccount.map((exclusion) => (
            <Panel key={exclusion.targetSystemId} title={exclusion.targetName}>
              <LeaveOut
                personId={id!}
                targetSystemId={exclusion.targetSystemId}
                targetName={exclusion.targetName}
                exclusion={exclusion}
                onChanged={reload}
              />
            </Panel>
          ))}

        <Link
          to={`/admin/people/${id}`}
          className="inline-block text-muted underline-offset-2 hover:text-ink hover:underline"
        >
          Back to this person
        </Link>
      </div>
    </>
  );
}
