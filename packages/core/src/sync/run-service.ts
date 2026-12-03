import type { TenantClient } from '@syntra/db';
import { withTenant } from '@syntra/db';
import {
  ldapConnector,
  traceConnector,
  type ObjectType,
  type SourceRecord,
} from '@syntra/connectors';
import { currentTenant } from '../tenant-context.js';
import { storableCause } from '../storable-text.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { mappingsFor, sourceWithPassword } from './source-service.js';
import {
  isMappingFailure,
  mapRecord,
  type DirectoryObject,
  type MappingRule,
} from './mapping.js';
import { absentAnchors, correlate, type ExistingObject } from './correlate.js';
import { normaliseDn, parentDn } from './dn.js';
import {
  diffMemberships,
  diffObjects,
  type MembershipState,
  type ProposedChange,
} from './diff.js';
import { evaluateGuard } from './guard.js';
import { applyChange } from './apply.js';
import { recordEvent } from '../audit/audit-service.js';
import {
  noActiveRequest,
  READ_CHECKPOINT_EVERY,
  RunCancelledSignal,
  RunNotAppliableError,
  cancellationRequested,
  finishWithCancellationCheck,
  honouredCancellation,
  requestCancellation,
  type CancelResult,
  type CancellableRunDelegate,
} from '../jobs/cancellation.js';

/**
 * `SyncRun` through the shape `jobs/cancellation.ts` works on. The cast is the
 * one place the generated delegate is narrowed to the columns the three
 * cancellable run tables share; see `CancellableRunDelegate`.
 */
const runs = (tx: TenantClient) => tx.syncRun as unknown as CancellableRunDelegate;

/**
 * Statuses a cancel honours on the spot: nothing is working on the run.
 * `previewed`, `blocked` and `partially_applied` are waiting for a person, and
 * cancelling them discards what is still proposed.
 */
const CANCEL_IMMEDIATELY = ['queued', 'previewed', 'blocked', 'partially_applied'] as const;
/** Statuses with a worker whose checkpoints will see a request. */
const CANCEL_COOPERATIVELY = ['running', 'applying'] as const;
/** Written on every change a cancellation left unapplied. */
const CANCELLED_CHANGE_MESSAGE = 'Not applied: run cancelled.';
/** Statuses an apply refuses outright. */
const NOT_APPLIABLE = ['queued', 'running', 'cancelled', 'failed'] as const;

/**
 * Reads the source, computes the whole diff, and stops.
 *
 * Nothing here writes to the directory. The run and its proposed changes are
 * the entire output, which is what makes "what you reviewed is what you
 * applied" true rather than approximately true.
 *
 * Takes a tenantId, not a caller's transaction, and opens its own
 * transactions internally. The read from the directory and the diff
 * computation can fail partway through (a dropped LDAP connection, a
 * paging error); when that happens the run still needs to be durably
 * marked `failed` with a reason. If all of this ran inside one transaction
 * supplied by the caller, the failure would have already aborted that
 * transaction, and the very `syncRun.update()` meant to record the failure
 * would fail too — leaving the run stuck at `running` forever. Running the
 * failure-recording update in a fresh transaction is what makes it durable.
 *
 * ## Why this is several short transactions and not one
 *
 * `withTenant` is `prisma.$transaction(fn)`, and the client is built with no
 * `transactionOptions`, so Prisma's defaults apply: a five-second budget for
 * the whole callback. Reading a production-sized directory over the network
 * takes longer than that on its own, so a single transaction spanning the
 * LDAP read aborts with P2028 and every run against a real directory fails.
 * Raising the timeout is not the fix either — that holds a pooled database
 * connection open across a network read to a third-party server.
 *
 * So the work is phased. Each phase that touches a tenant-scoped table gets
 * its own short `withTenant`; the LDAP read (phase 3) and the diff
 * computation (phase 5) touch no database at all and run outside any
 * transaction. Nothing carries a `tx` handle across a phase boundary.
 *
 * **Phase 6 must stay one transaction.** The proposed changes and the run's
 * terminal status commit together or not at all, which is what keeps the
 * spec's promise (section 8) that "a run that fails partway writes no changes
 * at all". Splitting it would allow a run marked `previewed` with no changes
 * recorded, or changes recorded against a run still marked `running`. Equally,
 * do not re-merge the earlier phases back into it: one long transaction around
 * the directory read is the exact bug this shape exists to prevent.
 */
export async function previewRun(
  tenantId: string,
  provider: MasterKeyProvider,
  sourceId: string,
  /**
   * A run row that already exists, from `queueRun`.
   *
   * The manual endpoint has to hand the caller a run id before the directory
   * read starts — that is the whole point of queueing it — so the row is made
   * there and adopted here. Absent, this creates its own, which is what the
   * scheduler's unattended path does.
   */
  existingRunId?: string,
) {
  // Phase 1: create the run row, so there is something to mark `failed` no
  // matter where the rest of this gives out.
  const { run, claimed } = await withTenant(tenantId, async (tx) => {
    const source = await tx.directorySource.findUnique({ where: { id: sourceId } });
    if (!source) throw new Error(`no such source: ${sourceId}`);
    const boundTenant = await currentTenant(tx);
    if (existingRunId !== undefined) {
      // `queued` becomes `running` HERE, not when the job was accepted. The
      // status is about what is happening to the directory, and between the
      // two a job can sit in the queue for as long as the queue is busy.
      //
      // Only from `queued`. A run cancelled while queued stays cancelled, and
      // a second delivery of the same job finds the run already running or
      // finished and leaves it, rather than reading the directory again and
      // writing a second set of proposed changes onto it.
      const { count } = await tx.syncRun.updateMany({
        where: { id: existingRunId, status: 'queued' },
        data: { status: 'running', startedAt: new Date() },
      });
      return {
        run: await tx.syncRun.findUniqueOrThrow({ where: { id: existingRunId } }),
        claimed: count === 1,
      };
    }
    return { run: await tx.syncRun.create({ data: { tenantId: boundTenant, sourceId } }), claimed: true };
  });
  if (!claimed) return run;

  /**
   * A checkpoint: stop here if somebody asked. Throws to the catch below,
   * which records `cancelled`. Never inside a transaction and always before
   * the plan is written, so a cancelled preview proposes nothing.
   */
  const checkpoint = async () => {
    const asked = await withTenant(tenantId, (tx) => cancellationRequested(runs(tx), run.id));
    if (asked) throw new RunCancelledSignal(run.id);
  };

  try {
    // Phase 2: read the configuration out, then close the transaction. Plain
    // data, deliberately not a `tx` handle — nothing downstream may hold one
    // open across the directory read.
    const prepared = await withTenant(tenantId, async (tx) => {
      const source = await tx.directorySource.findUnique({ where: { id: sourceId } });
      if (!source) throw new Error(`no such source: ${sourceId}`);

      const config = await sourceWithPassword(tx, provider, sourceId);
      if (!config) throw new Error(`Source "${source.name}" has no configuration or credential.`);

      return {
        config,
        rules: await mappingsFor(tx, sourceId),
        thresholdPercent: source.deactivationThresholdPercent,
      };
    });

    // Phase 3: the directory read, outside any transaction. This is the slow,
    // network-bound part, and it holds no database connection while it runs.
    //
    // Checkpointed every READ_CHECKPOINT_EVERY records, because this is the
    // phase that can run for most of an hour. Leaving the loop by a throw
    // returns the connector's iterator, which closes the LDAP connection.
    const records: SourceRecord[] = [];
    for await (const record of traceConnector('ldap', ldapConnector).read(prepared.config)) {
      records.push(record);
      if (records.length % READ_CHECKPOINT_EVERY === 0) await checkpoint();
    }
    await checkpoint();

    // Phase 4: one short transaction for the whole database-side snapshot the
    // diff is computed against. `loadExisting` returns each row's current
    // field values alongside it, so this is three `findMany`s and not the six
    // it was when the field maps were loaded per object type.
    const snapshot = await withTenant(tenantId, async (tx) => ({
      existing: await loadExisting(tx, prepared.rules),
      memberships: await currentMemberships(tx, sourceId),
    }));

    // Phase 5: pure computation. No transaction, no I/O.
    const computed = computeDiff({
      records,
      rules: prepared.rules,
      sourceId,
      existing: snapshot.existing,
      currentMemberships: snapshot.memberships,
      thresholdPercent: prepared.thresholdPercent,
    });

    // Phase 6: the proposed changes and the run's terminal status, together.
    return await withTenant(tenantId, async (tx) => {
      const tenant = await currentTenant(tx);

      // The last checkpoint, and the one that closes the race. The terminal
      // status is written FIRST and conditionally: a request that committed
      // before this statement makes it match nothing, and the throw rolls the
      // transaction back with no change written. A request arriving after it
      // waits on this row lock, then finds `previewed` and cancels that
      // outright — also with nothing applied.
      const terminal = await tx.syncRun.updateMany({
        where: { id: run.id, ...noActiveRequest() },
        data: {
          status: computed.verdict.blocked ? 'blocked' : 'previewed',
          blockedReason: computed.verdict.blocked ? computed.verdict.reason : null,
          // Only the threshold refusal is confirmable. A run that read nothing
          // is refused outright, so it is written `false` rather than left to
          // read as "an administrator could wave this through".
          requiresConfirmation: computed.verdict.blocked
            ? computed.verdict.requiresConfirmation
            : false,
          recordsRead: records.length,
          unresolvedMembers: computed.unresolvedMembers,
          mappingFailures: computed.mappingFailures,
          mappingFailureReasons: computed.mappingFailureReasons,
          finishedAt: new Date(),
        },
      });
      if (terminal.count === 0) throw new RunCancelledSignal(run.id);

      await tx.syncChange.createMany({
        data: computed.changes.map((c) => ({
          tenantId: tenant,
          runId: run.id,
          changeType: c.changeType,
          targetType: c.targetType,
          targetId: c.targetId,
          sourceAnchor: c.sourceAnchor,
          before: (c.before ?? undefined) as never,
          after: (c.after ?? undefined) as never,
          status: c.status,
          message: c.message ?? null,
        })),
      });

      return tx.syncRun.findUniqueOrThrow({ where: { id: run.id } });
    });
  } catch (cause) {
    if (cause instanceof RunCancelledSignal) {
      // Honoured at a checkpoint. Nothing was proposed, so there is nothing
      // to review: the run says `cancelled` and when.
      return withTenant(tenantId, async (tx) => {
        await honourSyncCancellation(tx, run.id, 'preview');
        return tx.syncRun.findUniqueOrThrow({ where: { id: run.id } });
      });
    }
    // Covers phases 2 through 6. Its own transaction, because the one that
    // failed is already aborted and cannot accept this update.
    //
    // Through `finishWithCancellationCheck`: a run that failed before any
    // checkpoint saw a pending request ended on its own, and the request is
    // recorded as moot rather than left `requested` on a finished run.
    return withTenant(tenantId, async (tx) => {
      await finishWithCancellationCheck(runs(tx), run.id, {
        status: 'failed',
        error: storableCause(cause) || 'run failed',
        finishedAt: new Date(),
      });
      return tx.syncRun.findUniqueOrThrow({ where: { id: run.id } });
    });
  }
}

/**
 * Resolves a pending request as honoured and writes the evidence.
 *
 * The audit event names the person who ASKED as the actor: the checkpoint is
 * where their decision took effect, and a system-actor row would make "who
 * stopped this run" a two-query question.
 */
async function honourSyncCancellation(
  tx: TenantClient,
  runId: string,
  phase: 'preview' | 'apply',
  counts: Record<string, number> = {},
): Promise<void> {
  const { count } = await tx.syncRun.updateMany({
    where: { id: runId, cancelState: 'requested' },
    data: honouredCancellation(),
  });
  if (count === 0) return;
  // What the apply never reached is said on the changes themselves, which is
  // where the run's page shows them. A change left `proposed` on a finished
  // run reads as one nobody got to — true, but not WHY.
  await tx.syncChange.updateMany({
    where: { runId, status: 'proposed' },
    data: { status: 'skipped', message: CANCELLED_CHANGE_MESSAGE },
  });
  const run = await tx.syncRun.findUniqueOrThrow({ where: { id: runId } });
  await recordEvent(tx, {
    actorUserId: run.cancelRequestedByUserId,
    action: 'sync.run.cancelled',
    targetType: 'SyncRun',
    targetId: runId,
    outcome: 'success',
    sourceIp: null,
    payload: { phase, ...counts },
  });
}

/**
 * Asks a sync run to stop. Honoured at once for a run nothing is working on;
 * recorded for the next checkpoint of one that is reading or applying.
 *
 * Takes the caller's transaction so the request and its audit event commit
 * together. A pending run's still-proposed changes are marked `skipped` with
 * the reason, so the run's own page says why they never applied.
 */
export async function requestCancelSyncRun(
  tx: TenantClient,
  runId: string,
  actor: { userId: string; sourceIp: string | null },
): Promise<CancelResult> {
  const result = await requestCancellation(runs(tx), runId, actor.userId, {
    immediate: CANCEL_IMMEDIATELY,
    cooperative: CANCEL_COOPERATIVELY,
  });
  if (result.outcome === 'cancelled') {
    await tx.syncChange.updateMany({
      where: { runId, status: 'proposed' },
      data: { status: 'skipped', message: CANCELLED_CHANGE_MESSAGE },
    });
  }
  await recordEvent(tx, {
    actorUserId: actor.userId,
    action: 'sync.run.cancel',
    targetType: 'SyncRun',
    targetId: runId,
    outcome: 'success',
    sourceIp: actor.sourceIp,
    payload: { outcome: result.outcome, previousStatus: result.previousStatus },
  });
  return result;
}

/** Everything the diff correlates against, snapshotted in one transaction. */
interface ExistingSnapshot {
  objects: ExistingObject[];
  /**
   * Current stored field values, keyed by row id. Ids are unique across the
   * three object types, so one map serves all of them.
   */
  fields: Map<string, Record<string, string>>;
  /**
   * Fields the source does not write, keyed by row id. A login linked to a
   * person takes its email from the person, never from the directory.
   */
  locked?: Map<string, ReadonlySet<string>>;
}

interface DiffInput {
  records: SourceRecord[];
  rules: MappingRule[];
  sourceId: string;
  existing: ExistingSnapshot;
  currentMemberships: MembershipState[];
  thresholdPercent: number;
}

/**
 * The whole diff, as a pure function of what the source returned and what the
 * snapshot held. No transaction, no I/O: everything here is reproducible from
 * its inputs, which is what lets it sit between two short transactions rather
 * than inside one long one.
 */
function computeDiff(input: DiffInput) {
  const objects: DirectoryObject[] = [];

  // Anchors the source returned but that we could not turn into an object,
  // partitioned by type exactly as the correlation loop below is. These are
  // *not* absent: a record we failed to understand is still a record the
  // source has, and treating it as absent proposes deactivating a real person
  // on the strength of our own failure.
  const unmappable: Record<ObjectType, Set<string>> = {
    user: new Set(),
    group: new Set(),
    orgUnit: new Set(),
  };
  const failureReasons: string[] = [];
  let mappingFailures = 0;

  const unmappableAnchors = new Set<string>();

  const failed = (record: SourceRecord, reason: string) => {
    mappingFailures++;
    unmappable[record.objectType].add(record.anchor);
    unmappableAnchors.add(record.anchor);
    if (!failureReasons.includes(reason)) failureReasons.push(reason);
  };

  // Where each organizational unit SITS, keyed the way a child names it.
  //
  // Built from every record the source returned rather than from the mapped
  // ones: a unit whose `name` mapping failed is still a unit the directory
  // has, and its children are still inside it.
  const orgUnitAnchorByDn = new Map(
    input.records
      .filter((r) => r.objectType === 'orgUnit')
      .map((r) => [normaliseDn(r.dn), r.anchor]),
  );

  /**
   * The anchor of the organizational unit containing `dn`, or undefined.
   *
   * UNDEFINED IS NOT "NO PARENT". It means this run could not see the parent —
   * the unit sits above the configured search base, or its read failed — and
   * the caller must then propose nothing, leaving whatever placement Syntra
   * already holds. `fields` is differenced against what is stored, so an
   * omitted key produces no change and a key set to `''` proposes detaching
   * the row from its unit. Those are opposite answers, and the second one is
   * only ever correct when the directory actually said so.
   */
  const parentAnchorOf = (dn: string): string | undefined => {
    const parent = parentDn(dn);
    if (parent === null) return undefined;
    return orgUnitAnchorByDn.get(normaliseDn(parent));
  };

  for (const record of input.records) {
    // The connector could see the object but not read it in full — an Active
    // Directory group whose membership came back range-truncated. Treated
    // exactly like a mapping failure: counted, reported, excluded from the
    // diff, and never counted as absent.
    if (record.readFailure !== undefined) {
      failed(record, record.readFailure);
      continue;
    }

    const mapped = mapRecord(record, input.rules);
    // The anchor and the object type come from the record, not the failure:
    // the failure only knows what went wrong, and the set has to be keyed the
    // same way the per-type loop reads it.
    if (isMappingFailure(mapped)) failed(record, mapped.reason);
    else {
      // PLACEMENT IS NOT A MAPPING. `parentAnchor` rides in `fields` so the
      // ordinary field diff picks it up — before and after, one change, shown
      // to whoever reviews the run — but it is never something a mapping rule
      // may target: it comes from the directory's own hierarchy, and
      // `ASSIGNABLE_FIELDS` deliberately does not list it.
      //
      // Groups are left out. Syntra's `Group` has no organizational unit.
      //
      // Cleared before it is set, and unconditionally. `setMappings` refuses a
      // rule targeting `parentAnchor` — it is not in `ASSIGNABLE_FIELDS` — but
      // the apply-time gate that catches a rule stored before that check
      // existed now skips structural keys by construction, so this is the
      // place that has to be sure. A rule aiming a source attribute at
      // `parentAnchor` would otherwise survive here on exactly the records
      // whose real parent could not be resolved, and rewrite the hierarchy.
      delete mapped.fields.parentAnchor;
      if (record.objectType !== 'group') {
        const parent = parentAnchorOf(record.dn);
        if (parent !== undefined) mapped.fields.parentAnchor = parent;
      }
      objects.push(mapped);
    }
  }

  // Built from every record the source returned, not only the ones that
  // mapped. A member's anchor is known the moment the source names it; losing
  // that because some other attribute was missing would report a member the
  // source plainly returned as unresolved.
  const dnToAnchor = new Map(input.records.map((r) => [r.dn, r.anchor]));
  let unresolvedMembers = 0;
  // Groups holding a member DN this run could not resolve. Their membership
  // was read in part, and a partial read must not produce removals — see
  // `diffMemberships`.
  const incompleteGroups = new Set<string>();
  const changes: ProposedChange[] = [];

  // Groups that correlated cleanly. A conflict group is never created, so a
  // membership referencing one could never be applied: at apply time the
  // group lookup fails, the change is marked `failed`, and the whole run ends
  // `partially_applied` even though everything appliable applied cleanly. One
  // group colliding with a locally managed name should not make the run look
  // half-broken.
  const usableGroups = new Set<string>();

  // The same thing on the member axis. A user that correlates to a locally
  // managed account is a conflict and is never created with this source's
  // anchor, so an `add_member` naming it fails its user lookup at apply time
  // and drags the whole run to `partially_applied`.
  const usableMembers = new Set<string>();

  for (const type of ['user', 'group', 'orgUnit'] as const) {
    const ofType = objects.filter((o) => o.objectType === type);
    const rows = input.existing.objects.filter((e) => e.objectType === type);
    const correlations = correlate(ofType, rows, input.sourceId);
    const absent = absentAnchors(ofType, rows, input.sourceId, unmappable[type]);
    changes.push(...diffObjects(correlations, absent, input.existing.fields, input.existing.locked));

    if (type === 'group') {
      for (const correlation of correlations) {
        if (correlation.kind !== 'conflict') {
          usableGroups.add(correlation.object.anchor);
        }
      }
    }

    if (type === 'user') {
      for (const correlation of correlations) {
        if (correlation.kind !== 'conflict') {
          usableMembers.add(correlation.object.anchor);
        }
      }
    }
  }

  const membersNow = new Map(
    input.currentMemberships.map((m) => [m.groupAnchor, new Set(m.memberAnchors)]),
  );

  const desired: MembershipState[] = objects
    .filter((o) => o.objectType === 'group' && usableGroups.has(o.anchor))
    .map((group) => {
      const now = membersNow.get(group.anchor) ?? new Set<string>();
      const memberAnchors: string[] = [];

      for (const dn of group.memberDns) {
        const anchor = dnToAnchor.get(dn);
        if (!anchor) {
          // A DN naming nothing this read returned. It is NOT evidence that
          // the member left: a person who moved between organizational units
          // seconds ago is referenced by their old DN until the directory's
          // referential-integrity overlay catches up, and a member outside the
          // configured search base never appears in the read at all. Counted,
          // surfaced on the run, and — the load-bearing half — recorded as a
          // gap in this group's read, so no removal is proposed for it.
          unresolvedMembers++;
          incompleteGroups.add(group.anchor);
          continue;
        }
        // A member we could not map is left exactly as it stands: kept if
        // Syntra already holds the membership, not proposed if it does not.
        // Revoking someone's access because one of their attributes went
        // missing is the same mistake as deactivating them for it.
        if (unmappableAnchors.has(anchor) && !now.has(anchor)) continue;

        // The same rule for a member this run cannot resolve to a user of
        // this source: a conflicting account, or a DN that names something
        // that is not a user at all (a nested group). Dropping it outright
        // would be worse than proposing it — `desired` is differenced against
        // what Syntra holds, so an omitted anchor reads as "remove this
        // member" and revokes a real person's real access on the strength of
        // a name collision. Kept if held, not proposed if not.
        if (!usableMembers.has(anchor) && !now.has(anchor)) continue;
        memberAnchors.push(anchor);
      }

      return { groupAnchor: group.anchor, memberAnchors };
    });

  changes.push(...diffMemberships(desired, input.currentMemberships, incompleteGroups));

  // Derived from the same snapshot the diff was computed against rather than
  // from separate count queries: the numerator and the denominator have to
  // describe one moment for the share between them to mean anything.
  const activeFromSource = (type: ObjectType) =>
    input.existing.objects.filter(
      (e) =>
        e.objectType === type &&
        e.sourceId === input.sourceId &&
        e.status === 'active',
    ).length;

  const verdict = evaluateGuard({
    changes,
    recordsRead: input.records.length,
    activeUsersFromSource: activeFromSource('user'),
    activeGroupsFromSource: activeFromSource('group'),
    currentMembershipsFromSource: input.currentMemberships.reduce(
      (n, m) => n + m.memberAnchors.length,
      0,
    ),
    thresholdPercent: input.thresholdPercent,
  });

  return {
    changes,
    unresolvedMembers,
    mappingFailures,
    // Distinct, and capped: an outage that fails every record produces one
    // reason repeated, and the page needs a list an administrator can read.
    mappingFailureReasons: failureReasons.slice(0, 10),
    verdict,
  };
}

/**
 * The field a source correlates an object type on, as configured.
 *
 * `mapRecord` lets the LAST rule marked `isCorrelation` win, and this reads
 * the same way so the two sides of the comparison cannot disagree about which
 * mapping is the correlation one.
 *
 * The fallback is what the seeded defaults use, so a source whose mappings say
 * nothing about an object type behaves exactly as it did.
 */
function correlationFieldFor(
  rules: MappingRule[],
  objectType: ObjectType,
  fallback: string,
): string {
  const configured = rules
    .filter((rule) => rule.objectType === objectType && rule.isCorrelation)
    .at(-1);
  return configured?.targetField ?? fallback;
}

/**
 * Every row a run could correlate against, with its current field values, in
 * three queries. The field values ride along with the rows because the diff
 * needs both, and loading them separately meant reading each table twice.
 *
 * `rules` is here because CORRELATION IS CONFIGURED. This function used to set
 * every user's `correlationValue` to `u.login` unconditionally, while the
 * object side used whichever mapping is marked `isCorrelation` -- and
 * `setMappings` accepts that on `email` and `displayName` as readily as on
 * `login`. The two sides of the correlation compared different columns, so a
 * source correlating on email never produced the `conflict` it was supposed
 * to and proposed CREATING a second account for a person who already had one;
 * and a source email that happened to equal somebody's login reported a
 * conflict against a row it had nothing to do with.
 */
async function loadExisting(
  tx: TenantClient,
  rules: MappingRule[],
): Promise<ExistingSnapshot> {
  const users = await tx.user.findMany();
  const groups = await tx.group.findMany();
  const units = await tx.orgUnit.findMany();

  // Placement, expressed in the SOURCE's vocabulary rather than in local ids.
  // The diff compares what the directory says against what is stored, and the
  // directory speaks anchors; a row placed in a locally managed unit has no
  // anchor to offer and reads as unplaced, which is what makes the directory's
  // answer win.
  const anchorOfUnit = new Map(units.map((o) => [o.id, o.sourceAnchor ?? '']));
  const placement = (id: string | null): string =>
    id === null ? '' : (anchorOfUnit.get(id) ?? '');

  const fields = new Map<string, Record<string, string>>();
  for (const u of users) {
    fields.set(u.id, {
      login: u.login,
      email: u.email,
      displayName: u.displayName,
      parentAnchor: placement(u.orgUnitId),
    });
  }
  for (const g of groups) {
    fields.set(g.id, { name: g.name, description: g.description ?? '' });
  }
  for (const o of units) {
    fields.set(o.id, { name: o.name, parentAnchor: placement(o.parentId) });
  }

  // A linked login's email is its person's business email. Only when the
  // person has one: otherwise the login keeps the directory's address.
  const linkedPersonIds = [...new Set(users.flatMap((u) => (u.personId ? [u.personId] : [])))];
  const withEmail = linkedPersonIds.length === 0
    ? new Set<string>()
    : new Set(
        (
          await tx.person.findMany({
            where: { id: { in: linkedPersonIds }, businessEmail: { not: null } },
            select: { id: true, businessEmail: true },
          })
        )
          .filter((p) => p.businessEmail!.trim() !== '')
          .map((p) => p.id),
      );
  const locked = new Map<string, ReadonlySet<string>>();
  for (const u of users) {
    if (u.personId && withEmail.has(u.personId)) locked.set(u.id, new Set(['email']));
  }

  const userField = correlationFieldFor(rules, 'user', 'login');
  const groupField = correlationFieldFor(rules, 'group', 'name');
  const unitField = correlationFieldFor(rules, 'orgUnit', 'name');

  return {
    fields,
    locked,
    objects: [
      ...users.map((u) => ({
        id: u.id,
        objectType: 'user' as const,
        sourceId: u.sourceId,
        sourceAnchor: u.sourceAnchor,
        // A rule may name a field this row does not store -- `parentAnchor`,
        // say -- and an empty string would collide with every other such row.
        // Falling back to the login keeps the old behaviour for a mapping
        // nothing here can honour, rather than inventing a match.
        correlationValue: fields.get(u.id)?.[userField] ?? u.login,
        status: u.status,
      })),
      ...groups.map((g) => ({
        id: g.id,
        objectType: 'group' as const,
        sourceId: g.sourceId,
        sourceAnchor: g.sourceAnchor,
        correlationValue: fields.get(g.id)?.[groupField] ?? g.name,
        status: g.status,
      })),
      ...units.map((o) => ({
        id: o.id,
        objectType: 'orgUnit' as const,
        sourceId: o.sourceId,
        sourceAnchor: o.sourceAnchor,
        correlationValue: fields.get(o.id)?.[unitField] ?? o.name,
        status: 'active',
      })),
    ],
  };
}

async function currentMemberships(
  tx: TenantClient,
  sourceId: string,
): Promise<MembershipState[]> {
  const groups = await tx.group.findMany({
    where: { sourceId },
    include: { memberships: { include: { user: true } } },
  });

  return groups
    .filter((g) => g.sourceAnchor !== null)
    .map((g) => ({
      groupAnchor: g.sourceAnchor!,
      memberAnchors: g.memberships
        .map((m) => m.user.sourceAnchor)
        .filter((a): a is string => a !== null),
    }));
}

/**
 * Applies the proposed changes of a run, in the order they were computed so
 * that objects exist before memberships reference them. Conflicts are never
 * applied.
 *
 * Takes a tenantId, not a caller's transaction, and opens a fresh
 * `withTenant` transaction for each change. PostgreSQL aborts a transaction
 * the instant a statement inside it errors, so a single shared transaction
 * cannot both apply several changes and recover from one of them failing:
 * the very `syncChange.update()` meant to mark that change `failed` would
 * itself fail against the aborted transaction. Scoping each change to its
 * own transaction means one failure rolls back only that change — the
 * directory row and its `SyncChange` status commit together or not at all —
 * while every other change in the run is unaffected and the loop genuinely
 * continues.
 */
export async function applyRun(
  tenantId: string,
  runId: string,
  opts: { only?: string[]; except?: string[]; confirm?: boolean } = {},
) {
  const run = await withTenant(tenantId, (tx) =>
    tx.syncRun.findUnique({ where: { id: runId } }),
  );
  if (!run) throw new Error(`no such run: ${runId}`);

  // A blocked run is still fully readable, and one blocked only for exceeding
  // the threshold can be applied by someone who has read the numbers and said
  // so explicitly (spec section 9). A genuine cohort departure — a contractor
  // batch, a closed site — has to be processable through sync rather than by
  // hand. A run that read no records has `requiresConfirmation` false and is
  // refused whatever the caller sends, and the scheduler never passes
  // `confirm` at all, so `autoApply` can never satisfy this.
  if (run.status === 'blocked' && !(run.requiresConfirmation && opts.confirm)) {
    throw new Error(
      `Run is blocked: ${run.blockedReason ?? 'no reason recorded'}`,
    );
  }
  if ((NOT_APPLIABLE as readonly string[]).includes(run.status)) {
    throw new RunNotAppliableError(runId, run.status);
  }

  // Into `applying`, conditionally, so the console can show that an apply is
  // under way and offer to stop it. A marker and not a lock: Directory Sync
  // has no heartbeat or adoption, so a process that dies mid-apply leaves the
  // run `applying`, and applying it again must still resume it exactly as it
  // resumed a `previewed` run before this state existed.
  //
  // A request already waiting is honoured here, before the first change: the
  // resumed apply's first checkpoint, and the way a request against a run
  // whose worker died gets resolved at all.
  const started = await withTenant(tenantId, async (tx) => {
    if (run.cancelState === 'requested') return false;
    const { count } = await tx.syncRun.updateMany({
      where: { id: runId, status: run.status, ...noActiveRequest() },
      data: { status: 'applying' },
    });
    return count === 1;
  });
  if (!started) {
    return withTenant(tenantId, async (tx) => {
      await honourSyncCancellation(tx, runId, 'apply', { applied: 0 });
      const now = await tx.syncRun.findUniqueOrThrow({ where: { id: runId } });
      // Not a cancellation after all: the run moved between the read above and
      // the transition (a second apply finished, or somebody cancelled it
      // outright). Refused with the state it is actually in.
      if (now.status !== 'cancelled') throw new RunNotAppliableError(runId, now.status);
      return now;
    });
  }

  const changes = await withTenant(tenantId, (tx) =>
    tx.syncChange.findMany({
      where: {
        runId,
        status: 'proposed',
        ...(opts.only || opts.except
          ? {
              id: {
                ...(opts.only ? { in: opts.only } : {}),
                ...(opts.except ? { notIn: opts.except } : {}),
              },
            }
          : {}),
      },
      orderBy: { id: 'asc' },
    }),
  );

  // Three passes, each referencing only what the ones before it have written.
  //
  //   organizational units, parents first — a unit's `parentId` and a user's
  //     `orgUnitId` both name a unit row that this run may only just have
  //     created, and a child applied before its parent resolves the parent to
  //     nothing and lands at the top of the tree;
  //   then users and groups, which name units;
  //   then memberships, which name users and groups.
  //
  // `orderBy: { id: 'asc' }` above is uuid order, which is to say no order at
  // all. Nothing in the rows themselves records the hierarchy, so it is
  // reconstructed here from the anchors the diff already carries.
  const unitChanges = changes.filter((c) => c.changeType.endsWith('_org_unit'));
  const unitByAnchor = new Map(
    unitChanges.flatMap((c) => (c.sourceAnchor === null ? [] : [[c.sourceAnchor, c]] as const)),
  );

  const units: typeof changes = [];
  const placed = new Set<string>();
  const walking = new Set<string>();
  const place = (change: (typeof changes)[number]) => {
    if (placed.has(change.id)) return;
    // A cycle cannot come out of a directory, which is a tree. It can come out
    // of a bug, and the cost of one here is a hang rather than a wrong answer,
    // so it is cheaper to refuse to recurse than to prove it impossible.
    if (walking.has(change.id)) return;
    walking.add(change.id);
    const parentAnchor = ((change.after ?? {}) as Record<string, unknown>).parentAnchor;
    if (typeof parentAnchor === 'string' && parentAnchor !== '') {
      const parent = unitByAnchor.get(parentAnchor);
      if (parent !== undefined && parent.id !== change.id) place(parent);
    }
    walking.delete(change.id);
    placed.add(change.id);
    units.push(change);
  };
  for (const change of unitChanges) place(change);

  const ordered = [
    ...units,
    ...changes.filter(
      (c) => !c.changeType.endsWith('_member') && !c.changeType.endsWith('_org_unit'),
    ),
    ...changes.filter((c) => c.changeType.endsWith('_member')),
  ];

  let applied = 0;
  let cancelled = false;
  for (const change of ordered) {
    try {
      // The checkpoint shares the change's own transaction: it costs no extra
      // round trip, and it sits BETWEEN changes by construction — a change
      // either commits whole with its `SyncChange` status or not at all, so
      // there is no mid-write to stop in.
      const outcome = await withTenant(tenantId, async (tx) => {
        if (await cancellationRequested(runs(tx), runId)) return 'cancel' as const;
        const restrictedBy = await syncRestriction(tx, run.sourceId, change);
        if (restrictedBy !== null) {
          // Skipped, not failed: the next run proposes it again once the
          // restriction is lifted.
          await tx.syncChange.update({
            where: { id: change.id },
            data: {
              status: 'skipped',
              message: `Not applied: person restricted by privacy case ${restrictedBy}.`,
            },
          });
          await recordEvent(tx, {
            actorUserId: null,
            action: 'sync.change_withheld',
            targetType: change.targetType,
            targetId: change.targetId,
            outcome: 'success',
            sourceIp: null,
            payload: { runId, changeType: change.changeType, privacyCaseId: restrictedBy },
          });
          return 'withheld' as const;
        }
        await applyChange(tx, change, run.sourceId, runId);
        return 'applied' as const;
      });
      if (outcome === 'cancel') {
        cancelled = true;
        break;
      }
      if (outcome === 'withheld') continue;
      applied += 1;
    } catch (cause) {
      // A fresh transaction: the one applyChange ran in is already aborted
      // and cannot accept this update.
      await withTenant(tenantId, (tx) =>
        tx.syncChange.update({
          where: { id: change.id },
          data: {
            status: 'failed',
            message: cause instanceof Error ? cause.message : 'failed to apply',
          },
        }),
      );
    }
  }

  const remaining = await withTenant(tenantId, (tx) =>
    tx.syncChange.count({ where: { runId, status: 'proposed' } }),
  );
  const failed = await withTenant(tenantId, (tx) =>
    tx.syncChange.count({ where: { runId, status: 'failed' } }),
  );

  return withTenant(tenantId, async (tx) => {
    if (cancelled) {
      // Stopped between changes. Everything applied so far stays recorded as
      // applied; everything not reached is `skipped` with the reason, on a run
      // that can no longer apply it, and the next run re-proposes whatever is
      // still true. Honest, and reviewable change by change.
      await honourSyncCancellation(tx, runId, 'apply', { applied, failed, notAttempted: remaining });
    } else {
      await finishWithCancellationCheck(runs(tx), runId, {
        status: remaining > 0 || failed > 0 ? 'partially_applied' : 'applied',
        finishedAt: new Date(),
      });
    }
    return tx.syncRun.findUniqueOrThrow({ where: { id: runId } });
  });
}

/**
 * Marks a proposed change as skipped, so a run can be applied without it.
 *
 * Only a `proposed` change may be skipped. Flipping an already-applied change
 * to `skipped` would make the run's record state that a mutation which
 * committed to the directory never happened — falsifying what a run did, in a
 * product whose selling point is a tamper-evident log of exactly that.
 *
 * The status check is the `where` clause rather than a read followed by a
 * write, so two concurrent requests cannot both see `proposed` and both
 * proceed. The caller records the audit event in this same transaction.
 */
export async function skipChange(
  tx: TenantClient,
  changeId: string,
): Promise<void> {
  const { count } = await tx.syncChange.updateMany({
    where: { id: changeId, status: 'proposed' },
    data: { status: 'skipped' },
  });
  if (count === 0) {
    throw new Error('Only proposed changes can be skipped.');
  }
}

export async function listRuns(tx: TenantClient, sourceId?: string) {
  return tx.syncRun.findMany({
    where: sourceId ? { sourceId } : {},
    orderBy: { startedAt: 'desc' },
    take: 50,
  });
}

/**
 * Changes a processing restriction (a data-subject request) withholds: those
 * that write the person's account or widen what it reaches. Deactivation and
 * membership removal still apply, because a restriction must never keep
 * access alive.
 */
const RESTRICTION_WITHHELD_SYNC_CHANGES = new Set(['update_user', 'reactivate_user', 'add_member']);

/** The privacy case restricting the person behind this change's account, or null. */
async function syncRestriction(
  tx: TenantClient,
  sourceId: string,
  change: { changeType: string; targetId: string | null; after: unknown },
): Promise<string | null> {
  if (!RESTRICTION_WITHHELD_SYNC_CHANGES.has(change.changeType)) return null;
  let user: { personId: string | null } | null = null;
  if (change.changeType === 'add_member') {
    const anchor = ((change.after ?? {}) as Record<string, unknown>).memberAnchor;
    if (typeof anchor !== 'string') return null;
    user = await tx.user.findFirst({ where: { sourceId, sourceAnchor: anchor }, select: { personId: true } });
  } else if (change.targetId !== null) {
    user = await tx.user.findUnique({ where: { id: change.targetId }, select: { personId: true } });
  }
  if (user?.personId == null) return null;
  const person = await tx.person.findUnique({
    where: { id: user.personId },
    select: { processingRestrictedAt: true, processingRestrictedCaseId: true },
  });
  return person?.processingRestrictedAt ? (person.processingRestrictedCaseId ?? 'unknown') : null;
}
