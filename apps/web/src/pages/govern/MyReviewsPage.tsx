import { useState } from 'react';
import {
  Alert,
  Button,
  Check,
  Empty,
  Panel,
  ReasonDialog,
  SkeletonRows,
  StateBadge,
  useToast,
} from '@syntra/ui';
import { AppShell } from '../../components/AppShell.js';
import { api, ApiError, problemMessage } from '../../session/api.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { formatNow } from '../../i18n/format-now.js';
import { useT } from '../../i18n/LocaleProvider.js';
import { counted } from '../../i18n/english-plural.js';

interface ReviewItem {
  id: string;
  subjectKey: string;
  subjectName: string;
  resourceKind: string;
  resourceName: string;
  systemName: string;
  provenance: string;
  observedAt: string;
  observedVia: string;
  lastCertifiedAt: string | null;
  lastCertifiedBy: string | null;
  coverageStatus: string;
  sourceAgeHours: number | null;
  sourceSlaHours: number;
  riskFlags: string[];
  lastUseStatus: 'used' | 'not_since' | 'unknown' | null;
  lastUsedAt: string | null;
  campaign: { id: string; name: string; dueAt: string; allowBulkCertify: boolean };
}

const HIGH_RISK: Record<string, string> = {
  unattributable: 'no known source for this access',
  privileged: 'privileged access',
  sod_violation: 'part of an open segregation-of-duties violation',
  stale: 'source data is out of date',
  needs_review: 'job changed and access no longer matches',
  unused: 'dormant account or unused assignment',
};

const carveOut = (item: ReviewItem): string | null => {
  const flag = item.riskFlags.find((f) => f in HIGH_RISK);
  if (flag !== undefined) return HIGH_RISK[flag]!;
  if (item.coverageStatus !== 'complete') return 'source was not read in full';
  return null;
};

export function MyReviewsPage() {
  return (
    <AppShell>
      <Reviews />
    </AppShell>
  );
}

function Reviews() {
  const t = useT();
  const [sort, setSort] = useState<'resource' | 'last_used'>('resource');
  const { data, error, loading, reload } = useApiResource<{ items: ReviewItem[] }>(
    sort === 'last_used' ? '/api/portal/govern/reviews?sort=last_used' : '/api/portal/govern/reviews',
  );
  const [groupBy, setGroupBy] = useState<'subject' | 'resource'>('subject');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  // WHICH ITEM IS IN FLIGHT, not a single boolean. The queue is a page of
  // rows and disabling all of them while one is being decided would make a
  // twenty-item review a twenty-round-trip queue.
  const [deciding, setDeciding] = useState<string | null>(null);
  const toast = useToast();

  const items = data?.items ?? [];
  // Grouped by subject AND by resource at the reviewer's choice; the decisions
  // underneath are always per pair, which is what makes a partial answer
  // representable.
  const groups = new Map<string, ReviewItem[]>();
  for (const item of items) {
    const key = groupBy === 'subject' ? item.subjectName : item.resourceName;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }

  // The decision waiting for its comment, asked in a dialog.
  const [asking, setAsking] = useState<{ item: ReviewItem; decision: 'certify' | 'revoke' } | null>(
    null,
  );

  const send = async (item: ReviewItem, decision: 'certify' | 'revoke', comment: string | null) => {
    setDeciding(item.id);
    try {
      await api(`/api/portal/govern/reviews/${item.id}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, comment }),
      });
      setActionError(null);
      toast({ title: decision === 'certify' ? 'Kept' : 'Marked for removal' });
      reload();
    } finally {
      setDeciding(null);
    }
  };

  const decide = (item: ReviewItem, decision: 'certify' | 'revoke') => {
    // A revoke is a removal, and a double-click sent two: two decisions in the
    // audit trail for one item, and under `quorum: 'any'` a second decision
    // the state machine then has to reconcile against the first.
    if (deciding !== null) return;
    if (decision === 'revoke' || item.riskFlags.includes('unattributable')) {
      setAsking({ item, decision });
      return;
    }
    send(item, decision, null).catch((cause: unknown) =>
      setActionError(problemMessage(cause, 'Decision not saved. Try again.')),
    );
  };

  /**
   * ONE REQUEST PER CAMPAIGN, because the queue spans campaigns and the
   * endpoint does not.
   *
   * The list shows every open campaign's items together -- which is right; a
   * reviewer has one queue, not one per campaign -- and any bulk-enabled item
   * gets a checkbox. The request carried `items[0].campaign.id`, and
   * `bulkCertify` filters on it, so ids belonging to any other campaign were
   * neither certified nor listed in `refused`. They vanished: the selection
   * cleared, the page reloaded, and nothing anywhere said that half of what
   * was ticked had not happened. A reviewer who believed they had certified
   * twelve items had certified five.
   *
   * Grouping here rather than reorganising the page by campaign, because the
   * page is right and the endpoint's scope is a server-side detail the
   * reviewer should not have to work around.
   */
  const certifySelected = async () => {
    const byCampaign = new Map<string, string[]>();
    for (const item of items) {
      if (!selected.has(item.id)) continue;
      byCampaign.set(item.campaign.id, [
        ...(byCampaign.get(item.campaign.id) ?? []),
        item.id,
      ]);
    }

    setBulkBusy(true);
    setActionError(null);
    try {
      const results = await Promise.all(
        [...byCampaign].map(([campaignId, itemIds]) =>
          api<{ certified: number; refused: { reason: string }[] }>(
            '/api/portal/govern/reviews/bulk-certify',
            { method: 'POST', body: JSON.stringify({ campaignId, itemIds }) },
          ),
        ),
      );
      // EVERY refusal from EVERY request. Reporting one campaign's and
      // dropping the rest would be the same silence in a smaller shape.
      const refused = results.flatMap((r) => r.refused);
      setActionError(
        refused.length === 0
          ? null
          : `${refused.length} item(s) were not certified: ${refused
              .map((r) => r.reason)
              .join('; ')}`,
      );
      const certified = results.reduce((sum, r) => sum + r.certified, 0);
      // Refusals stay inline above, where they are read; the toast only says
      // how many took.
      toast({ title: `${counted(certified, 'item', 'items')} certified` });
      setSelected(new Set());
      reload();
    } catch (cause) {
      setActionError(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'Items not certified. Try again.',
      );
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-5xl px-6 py-8">
      <header className="mb-6">
        <h1 className="text-lg font-semibold text-ink">My reviews</h1>
      </header>

      {error && <Alert tone="danger">{error}</Alert>}
      {actionError && <Alert tone="danger">{actionError}</Alert>}

      <ReasonDialog
        open={asking !== null}
        onClose={() => setAsking(null)}
        title={asking?.decision === 'revoke' ? 'Remove access' : 'Keep access'}
        subject={
          asking &&
          `${asking.item.resourceName} for ${asking.item.subjectName} in ${asking.item.systemName}`
        }
        label={
          asking?.decision === 'revoke'
            ? 'Reason for removal'
            : 'No known source for this access. Who confirmed it, and why?'
        }
        confirmLabel={asking?.decision === 'revoke' ? 'Remove' : 'Keep'}
        tone={asking?.decision === 'revoke' ? 'danger' : 'primary'}
        errorText={(cause) => problemMessage(cause, 'Decision not saved. Try again.')}
        onSubmit={({ reason }) => (asking ? send(asking.item, asking.decision, reason) : undefined)}
      />
      {!data && loading && <SkeletonRows rows={6} cols={4} />}

      {data && items.length === 0 && (
        <Empty title="No reviews waiting" />
      )}

      {items.length > 0 && (
        <>
          <div className="mb-4 flex gap-2">
            <Button
              size="sm"
              variant={groupBy === 'subject' ? 'primary' : 'secondary'}
              onClick={() => setGroupBy('subject')}
            >
              Group by person
            </Button>
            <Button
              size="sm"
              variant={groupBy === 'resource' ? 'primary' : 'secondary'}
              onClick={() => setGroupBy('resource')}
            >
              Group by resource
            </Button>
            <Button
              size="sm"
              variant="secondary"
              aria-pressed={sort === 'last_used'}
              onClick={() => setSort(sort === 'last_used' ? 'resource' : 'last_used')}
            >
              {sort === 'last_used' ? t('reviews.sort_name') : t('reviews.sort_last_used')}
            </Button>
            {items.some((item) => item.campaign.allowBulkCertify) && (
              <Button
                size="sm"
                variant="secondary"
                disabled={selected.size === 0 || bulkBusy}
                loading={bulkBusy}
                onClick={() => void certifySelected()}
              >
                Certify selected ({selected.size})
              </Button>
            )}
          </div>

          {[...groups].map(([name, groupItems]) => (
            <Panel key={name} title={name} bodyClassName="divide-y divide-border-subtle">
              {groupItems.map((item) => {
                const reason = carveOut(item);
                return (
                  <div key={item.id} className="space-y-2 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="font-medium text-ink">
                          {groupBy === 'subject' ? item.resourceName : item.subjectName}
                          <span className="ml-2 text-muted">in {item.systemName}</span>
                        </p>
                        {/* How the person got it, in a sentence. */}
                        <p className="text-muted">{item.provenance}</p>
                        <p className="text-muted">
                          Last confirmed by {item.observedVia} on{' '}
                          {formatNow().date(item.observedAt)}.{' '}
                          {item.lastCertifiedAt === null
                            ? 'Never certified.'
                            : `Last certified by ${item.lastCertifiedBy} on ${formatNow().date(item.lastCertifiedAt)}.`}
                        </p>
                        {(item.lastUseStatus ?? null) !== null && (
                          <p className="text-muted">
                            {item.lastUseStatus === 'unknown' || item.lastUsedAt === null
                              ? t('reviews.last_use_unknown')
                              : t(item.lastUseStatus === 'used' ? 'reviews.last_used' : 'reviews.not_used_since', {
                                  date: formatNow().date(item.lastUsedAt),
                                })}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {item.riskFlags.map((flag) => (
                          <StateBadge key={flag} state="attention">
                            {flag.charAt(0).toUpperCase() + flag.slice(1).replace(/_/g, ' ')}
                          </StateBadge>
                        ))}
                      </div>
                    </div>

                    {/* Section 8 rule 5: the reviewer is told BEFORE they decide,
                        on the item, and the decision records the age. */}
                    {item.coverageStatus !== 'complete' && (
                      <Alert tone="warning" title="Out-of-date data">
                        {item.systemName} was last read {Math.round(item.sourceAgeHours ?? 0)} hours
                        ago, against a {item.sourceSlaHours}-hour SLA. Your decision records this.
                      </Alert>
                    )}

                    {/* The carve-out, in words rather than as a disabled button
                        with no explanation. */}
                    {reason !== null && (
                      <p className="text-muted">
                        Decide on its own, with a comment: {reason}.
                      </p>
                    )}

                    <div className="flex items-center gap-2">
                      {reason === null && item.campaign.allowBulkCertify && (
                        <Check
                          checked={selected.has(item.id)}
                          onChange={(on) => {
                            const next = new Set(selected);
                            if (on) next.add(item.id);
                            else next.delete(item.id);
                            setSelected(next);
                          }}
                          label="Include in bulk"
                        />
                      )}
                      <Button
                        size="sm"
                        disabled={deciding !== null}
                        loading={deciding === item.id}
                        onClick={() => decide(item, 'certify')}
                      >
                        Keep
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={deciding !== null}
                        loading={deciding === item.id}
                        onClick={() => decide(item, 'revoke')}
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                );
              })}
            </Panel>
          ))}
        </>
      )}
    </div>
  );
}
