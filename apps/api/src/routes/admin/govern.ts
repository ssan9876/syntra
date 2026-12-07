import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  acceptFindingBody,
  approvalReportQuery,
  assignFindingBody,
  buildSnapshotBody,
  changeReportQuery,
  ruleMiningQuery,
  classificationBody,
  denyOrphanBody,
  evidencePackBody,
  exportCsvBody,
  findingQuery,
  governSettingsBody,
  governSnapshotQuery,
  businessFunctionBody,
  campaignListQuery,
  confirmBatchBody,
  createCampaignBody,
  decideExceptionBody,
  revokeExceptionBody,
  extendCampaignBody,
  graphQuery,
  idParam,
  previewReviewersBody,
  previewScopeBody,
  rebaseCampaignBody,
  requestExceptionBody,
  skipDispatchBody,
  sodRuleBody,
  sodRulePreviewBody,
  violationQuery,
  personParam,
  personReportQuery,
  refreshSourceParams,
  resolveRemediationBody,
  systemReportQuery,
} from '@syntra/contracts';
import {
  CampaignRefusedError,
  ExceptionRefusedError,
  PERMISSIONS,
  PROVISION_JOB,
  GOVERN_DORMANCY_JOB,
  governJobPayload,
  mineFromSnapshot,
  RevocationRefusedError,
  SYNC_JOB,
  acceptFinding,
  assignFinding,
  computeRevocationBatch,
  confirmRevocationBatch,
  createCampaign,
  decideSodException,
  revokeSodException,
  extendCampaign,
  previewCampaignScope,
  previewReviewerResolution,
  previewSodRuleImpact,
  rebaseCampaign,
  requestSodException,
  skipDispatch,
  startCampaign,
  upsertBusinessFunction,
  upsertSodRule,
  buildSnapshot,
  createEvidencePack,
  type CheckpointSigner,
  fetchEvidencePack,
  denyProposal,
  governReadScope,
  governSettings,
  holdsGovernPermission,
  integrityStatus,
  parseSubjectKey,
  personIdsInScope,
  provisionJobPayload,
  readableSnapshot,
  resolveRemediationItem,
  setResourceClassification,
  syncJobPayload,
  updateGovernSettings,
  verifyFull,
  verifyIncremental,
  whatChanged,
  whatDoesPersonHold,
  whoApprovedIt,
  whoHasAccessToSystem,
  type ChangeReport,
  type GovernScope,
  type Permission,
  type Scheduler,
} from '@syntra/core';
import { ProblemError } from '../../plugins/problem-json.js';
import {
  declareGuardPermissions,
  requirePermission,
  tokenScopeAllows,
} from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';
import { queueExportFor, schedulerOr503 } from './exports.js';

/**
 * `govern.read`, respecting an org-unit scope.
 *
 * `requirePermission(PERMISSIONS.GOVERN_READ)` cannot be used: it asks Core's
 * `hasPermission` with no scope, and Core deliberately refuses a scoped
 * assignment asked unscoped. A team lead with `govern.read` on their own
 * department would get 403 on every screen.
 *
 * This admits any holder — scoped or not — and stashes the resolved scope on
 * the request, so every handler can apply it. Section 21: the scope is
 * respected on EVERY READ PATH, not only on the list.
 */
function requireGovernRead(alsoRequire?: Permission) {
  const guard = async function guard(request: FastifyRequest): Promise<void> {
    // The token half of the intersection `requirePermission` applies: a token
    // not scoped to `govern.read` reads nothing here, whatever its account
    // holds.
    const scope = await request.db((tx) => governReadScope(tx, request.session.userId));
    if (scope.kind === 'none' || !tokenScopeAllows(request, PERMISSIONS.GOVERN_READ)) {
      throw new ProblemError(403, 'forbidden', 'Forbidden', 'Requires govern.read');
    }
    // The export route needs `govern.export` AS WELL, and it still needs the
    // resolved scope — which is why it cannot use `requirePermission` alone.
    // That is exactly how the export ended up reading the whole tenant for a
    // department-scoped holder: a different guard on the same report.
    if (alsoRequire !== undefined) {
      // `holdsGovernPermission`, not Core's `hasPermission`: the same scoped
      // role that carries `govern.read` usually carries `govern.export` too,
      // and asking Core unscoped refuses it — which would leave a department
      // lead able to read their department on the screen and unable to export
      // the very same rows. The scope gates WHAT comes out, and the row filter
      // below is what enforces that.
      const held = await request.db((tx) =>
        holdsGovernPermission(tx, request.session.userId, alsoRequire),
      );
      if (!held || !tokenScopeAllows(request, alsoRequire)) {
        throw new ProblemError(403, 'forbidden', 'Forbidden', `Requires ${alsoRequire}`);
      }
    }
    Reflect.set(request, 'governScope', scope);
  };
  // What the published OpenAPI description reports for these routes. See
  // `declareGuardPermissions`: this guard is not `requirePermission`, so the
  // route catalog cannot read it off otherwise.
  return alsoRequire === undefined
    ? declareGuardPermissions(guard, PERMISSIONS.GOVERN_READ)
    : declareGuardPermissions(guard, PERMISSIONS.GOVERN_READ, alsoRequire);
}

/**
 * Every Govern READ route, and whether it applies the org-unit scope.
 *
 * §21: "`govern.read` is scopeable to an organizational unit, and reporting
 * screens respect the scope on every read path, not only on the list." The
 * list is here so the structural test can enumerate it, and the EXEMPT entries
 * are named one at a time with a reason. Adding a read route and forgetting
 * the scope is then a test failure rather than a disclosure.
 */
export const GOVERN_READ_ROUTES: readonly { path: string; scoped: boolean; why?: string }[] = [
  {
    path: 'GET /govern/evidence/:id',
    scoped: false,
    why: 'a bundle is a signed artifact over a campaign or a snapshot as a whole; it cannot be partially disclosed and is gated on govern.export instead',
  },
  {
    path: 'GET /govern/snapshots',
    scoped: false,
    why: 'a snapshot is tenant-wide metadata and names no person',
  },
  {
    path: 'GET /govern/snapshots/:id',
    scoped: false,
    why: 'counts and sources; no per-person rows',
  },
  {
    path: 'GET /govern/snapshots/:id/coverage',
    scoped: false,
    why: 'regions of the world, not people',
  },
  {
    // SCOPED, and not exempt like the three snapshot routes above it.
    //
    // A candidate names no person, which is the argument for exempting it and
    // the argument is wrong: it names a COHORT and counts it. "Everyone in
    // Engineering holds all-staff, and forty others do too" tells a
    // department lead the size and the access shape of a department they
    // cannot otherwise see. Aggregates over people are still about people.
    path: 'GET /govern/snapshots/:id/rule-candidates',
    scoped: true,
  },
  { path: 'GET /govern/reports/system', scoped: true },
  { path: 'GET /govern/reports/person/:personId', scoped: true },
  { path: 'GET /govern/reports/changes', scoped: true },
  { path: 'GET /govern/reports/approval', scoped: true },
  { path: 'POST /govern/exports/csv', scoped: true },
  { path: 'GET /govern/findings', scoped: true },
  { path: 'GET /govern/remediation', scoped: true },
  {
    path: 'GET /govern/orphans',
    scoped: false,
    why: 'an orphan account belongs to nobody, so it is in no org unit; §6 says a scoped reader must still see that they exist',
  },
  {
    path: 'GET /govern/integrity',
    scoped: false,
    why: 'the audit chain is tenant-wide and names no person',
  },
  {
    path: 'GET /govern/settings',
    scoped: false,
    why: 'the tenant’s thresholds and cadences; it names no person and a scoped reader still has to see what the guard is set to',
  },
  // ---- slice 2 -----------------------------------------------------------
  {
    path: 'GET /govern/campaigns',
    scoped: false,
    why: 'a campaign is a scope and a set of dates; the per-person rows are its items and those are not returned here',
  },
  { path: 'GET /govern/campaigns/:id', scoped: true },
  { path: 'GET /govern/batches/:id', scoped: true },
  {
    path: 'GET /govern/sod/functions',
    scoped: false,
    why: 'a business function is a set of resources and names no person but its owner',
  },
  {
    path: 'GET /govern/sod/rules',
    scoped: false,
    why: 'a rule relates two business functions; who violates it is the violations list below',
  },
  { path: 'GET /govern/sod/violations', scoped: true },
  { path: 'GET /govern/sod/graph', scoped: true },
  // A POST, and on this list because `requireGovernRead` is what admits a
  // scoped holder to it -- not the method. It reads a violation by id to
  // resolve the rule and the person, so it is a read path and §21 applies.
  { path: 'POST /govern/sod/violations/:id/except', scoped: true },
];

/**
 * Is this finding about somebody the reader may see?
 *
 * Conservative in the safe direction: a finding whose subject is a person the
 * reader is not scoped to is withheld, and a finding about a SOURCE, a
 * SNAPSHOT or a CAMPAIGN — which name no person — is shown. A finding whose
 * subject cannot be resolved to a person is shown, because a scoped reader
 * withheld from `coverage_gap` would read the coverage figure as complete.
 */
function findingInScope(
  finding: { subjectRefType: string; subjectRefId: string; detail: unknown },
  admitted: ReadonlySet<string>,
): boolean {
  if (finding.subjectRefType === 'person') return admitted.has(finding.subjectRefId);
  const subjectKey = (finding.detail as { subjectKey?: unknown } | null)?.subjectKey;
  if (typeof subjectKey !== 'string') return true;
  const parsed = parseSubjectKey(subjectKey);
  return parsed === null || parsed.kind !== 'person' || admitted.has(parsed.personId);
}

/**
 * `whatChanged`'s body, filtered to the persons a scoped reader may see, with
 * the withheld count STATED rather than silently removed — §6's rule that
 * nobody reads a report as complete while part of it is not shown.
 */
function scopedChangeReport(
  body: ChangeReport,
  admitted: ReadonlySet<string> | 'all',
): ChangeReport & { withheldForScope: number } {
  if (admitted === 'all') return { ...body, withheldForScope: 0 };
  const visible = body.observedChanges.filter(
    (e) => e.personId !== null && admitted.has(e.personId),
  );
  return {
    ...body,
    observedChanges: visible,
    withheldForScope: body.observedChanges.length - visible.length,
  };
}

const scopeOf = (request: FastifyRequest): GovernScope =>
  Reflect.get(request, 'governScope') as GovernScope;

export async function registerAdminGovernRoutes(
  app: FastifyInstance,
  options: {
    scheduler?: () => Scheduler | null;
    publicUrl?: string;
    /**
     * The deployment's checkpoint signer, the SAME one the scheduler uses.
     * Without it `verifyIncremental` is handed `null` here and condemns a
     * checkpoint this deployment signed itself.
     */
    checkpointSigner?: () => CheckpointSigner | null;
  } = {},
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  // ---- snapshots and coverage --------------------------------------------
  app.get('/govern/snapshots', { preHandler: requireGovernRead() }, async (request) => {
    const { limit } = governSnapshotQuery.parse(request.query);
    return request.db(async (tx) => ({
      snapshots: await tx.accessSnapshot.findMany({ orderBy: { asOf: 'desc' }, take: limit }),
    }));
  });

  app.post(
    '/govern/snapshots',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const body = buildSnapshotBody.parse(request.body ?? {});
      // `buildSnapshot` opens its own short transactions; it is not called
      // inside `request.db`, which would nest one inside another.
      return buildSnapshot(request.tenantId, {
        kind: body.kind,
        actorUserId: request.session.userId,
      });
    },
  );

  app.get('/govern/snapshots/:id', { preHandler: requireGovernRead() }, async (request) => {
    const { id } = idParam.parse(request.params);
    return request.db(async (tx) => {
      const snapshot = await readableSnapshot(tx, id);
      const gapsByKind = await tx.coverageGap.groupBy({
        by: ['kind'],
        where: { snapshotId: id },
        _count: { _all: true },
      });
      return { snapshot, gapsByKind };
    });
  });

  /**
   * The rules this snapshot's data already implies.
   *
   * A READ, and only a read. Nothing here creates a business rule: a rule
   * mined from current state encodes the accidents along with the policy,
   * including the ones a certification campaign is about to revoke. The value
   * is entirely in showing somebody a candidate with its numbers attached.
   *
   * Read behind `requireGovernRead` like every other snapshot view, because
   * that is what it is — a different arithmetic over rows the caller can
   * already see.
   */
  app.get('/govern/snapshots/:id/rule-candidates', { preHandler: requireGovernRead() }, async (request) => {
    const { id } = idParam.parse(request.params);
    const query = ruleMiningQuery.parse(request.query);
    const scope = scopeOf(request);
    return request.db(async (tx) => {
      await readableSnapshot(tx, id);
      const admitted =
        scope.kind === 'tenant' ? null : [...(await personIdsInScope(tx, scope))];
      return {
        candidates: await mineFromSnapshot(tx, id, { ...query, personIds: admitted }),
      };
    });
  });

  app.get('/govern/snapshots/:id/coverage', { preHandler: requireGovernRead() }, async (request) => {
    const { id } = idParam.parse(request.params);
    return request.db(async (tx) => {
      await readableSnapshot(tx, id);
      return { gaps: await tx.coverageGap.findMany({ where: { snapshotId: id }, take: 500 }) };
    });
  });

  /**
   * Refresh now enqueues the OWNING SUBSYSTEM's existing job on the existing
   * queue, and says whose job it enqueued. Govern does not read the target and
   * does not hold the answer.
   */
  app.post(
    '/govern/sources/:kind/:id/refresh',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const { kind, id } = refreshSourceParams.parse(request.params);
      const scheduler = options.scheduler?.() ?? null;
      if (scheduler === null) {
        throw new ProblemError(
          503,
          'scheduler-unavailable',
          'Background jobs are not running',
          'Nothing was queued. Check the API log.',
        );
      }
      // The source is looked up in THIS tenant before a job is queued for it.
      // It was not: another tenant's id queued a job (which then found
      // nothing, under RLS) and the caller was told it had been enqueued.
      const exists = await request.db((tx) =>
        kind === 'directorySource'
          ? tx.directorySource.findUnique({ where: { id }, select: { id: true } })
          : tx.targetSystem.findUnique({ where: { id }, select: { id: true } }),
      );
      if (!exists) throw new ProblemError(404, 'not-found', 'Source not found');
      if (kind === 'directorySource') {
        await scheduler.enqueue(SYNC_JOB, syncJobPayload(request.tenantId, id));
        return { enqueued: SYNC_JOB, owner: 'Directory Sync' };
      }
      await scheduler.enqueue(PROVISION_JOB, provisionJobPayload(request.tenantId, id));
      return { enqueued: PROVISION_JOB, owner: 'Provision' };
    },
  );

  // ---- the four reports ---------------------------------------------------
  app.get('/govern/reports/system', { preHandler: requireGovernRead() }, async (request) => {
    const query = systemReportQuery.parse(request.query);
    const report = await whoHasAccessToSystem(request.tenantId, query);
    const scope = scopeOf(request);
    if (scope.kind === 'tenant') return report;

    // The scope is applied to the ROWS, not only to the list of systems. A
    // report that filtered the index and not the detail would hand a
    // department lead the whole tenant one click in.
    const admitted = await request.db((tx) => personIdsInScope(tx, scope));
    if (admitted === 'all') return report;

    // AN UNATTRIBUTED ACCOUNT IS KEPT. It belongs to nobody, so it sits in no
    // org unit and no scope admits it — but §6 is explicit: "Nobody may read a
    // per-person report as complete while accounts belonging to nobody are in
    // the same systems." Dropping those rows while the header still carries the
    // tenant's `unattributedAccountCount` gives a scoped reader a report whose
    // header and body disagree, and the disagreement is invisible.
    const rows = report.body.rows.filter(
      (row) => row.personId === null || admitted.has(row.personId),
    );
    return {
      ...report,
      body: {
        ...report.body,
        rows,
        withheldForScope: report.body.rows.length - rows.length,
      },
    };
  });

  app.get(
    '/govern/reports/person/:personId',
    { preHandler: requireGovernRead() },
    async (request) => {
      const { personId } = personParam.parse(request.params);
      const query = personReportQuery.parse(request.query);
      const scope = scopeOf(request);
      if (scope.kind !== 'tenant') {
        const admitted = await request.db((tx) => personIdsInScope(tx, scope));
        if (admitted !== 'all' && !admitted.has(personId)) {
          // 404, not 403. A 403 confirms the person exists, and the existence
          // of a person in another department is itself information.
          throw new ProblemError(404, 'not-found', 'Not found');
        }
      }
      return whatDoesPersonHold(request.tenantId, { ...query, personId });
    },
  );

  app.get('/govern/reports/changes', { preHandler: requireGovernRead() }, async (request) => {
    const report = await whatChanged(request.tenantId, changeReportQuery.parse(request.query));
    const scope = scopeOf(request);
    if (scope.kind === 'tenant') return report;

    // §21: the scope is respected on EVERY READ PATH, not only on the list.
    // `whatChanged` returns tenant-wide `HoldingEvent` rows, and a change
    // report is a per-person record of what somebody gained and lost.
    const admitted = await request.db((tx) => personIdsInScope(tx, scope));
    return { ...report, body: scopedChangeReport(report.body, admitted) };
  });

  app.get('/govern/reports/approval', { preHandler: requireGovernRead() }, async (request) => {
    const query = approvalReportQuery.parse(request.query);
    const scope = scopeOf(request);
    if (scope.kind !== 'tenant') {
      // This report is about one subject, so the scope check is the same
      // 404-not-403 as the person report: the existence of a person in another
      // department is itself information.
      const admitted = await request.db((tx) => personIdsInScope(tx, scope));
      const subject = parseSubjectKey(query.subjectKey);
      const personId = subject?.kind === 'person' ? subject.personId : null;
      if (admitted !== 'all' && (personId === null || !admitted.has(personId))) {
        throw new ProblemError(404, 'not-found', 'Not found');
      }
    }
    return whoApprovedIt(request.tenantId, query);
  });

  // ---- export -------------------------------------------------------------
  app.post(
    '/govern/exports/csv',
    { preHandler: requireGovernRead(PERMISSIONS.GOVERN_EXPORT) },
    async (request, reply) => {
      const query = exportCsvBody.parse(request.body ?? {});

      // ASYNCHRONOUS NOW (backlog #48). This used to build the whole CSV
      // inside the request -- every holding of a system in one response, with
      // no bound but the snapshot -- and hand it over unsealed and
      // unwatermarked. It is now a `govern_access` export: a background job
      // generates it, filtered to the requester's Govern scope AS IT STANDS
      // WHEN THE JOB RUNS (`governAccessCsv`, the same §21 filter this route
      // applied inline), seals it, watermarks every row, and the download
      // re-checks the permission and refuses if the scope has changed since.
      // `requireGovernRead(GOVERN_EXPORT)` above stays: it is still the door,
      // and the structural scope test still finds this route through it.
      const scheduler = schedulerOr503(options.scheduler);
      const created = await queueExportFor(request, scheduler, {
        kind: 'govern_access',
        params: query,
        ttlHours: 24,
      });
      // Said back to the caller, so the console can tell a department lead
      // before the file exists that it will hold their department only. The
      // filter itself is applied by the job, from the scope as it is then.
      const scope = scopeOf(request);
      return reply
        .status(202)
        .send({ export: created, scope: scope.kind === 'orgUnits' ? 'org_units' : 'tenant' });
    },
  );

  app.post(
    '/govern/evidence',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_EXPORT) },
    async (request) => {
      const body = evidencePackBody.parse(request.body ?? {});
      return createEvidencePack(request.tenantId, request.session.userId, body);
    },
  );

  app.get(
    '/govern/evidence/:id',
    // `govern.export` rather than `govern.read`: this returns the whole signed
    // document, which is the same act as creating one. "Reading a screen and
    // walking out with a file are different acts with different consequences,
    // and only one of them is a copy."
    { preHandler: requireGovernRead(PERMISSIONS.GOVERN_EXPORT) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { bundle, digestMatches } = await fetchEvidencePack(request.tenantId, id);
      // Returned, never thrown. A bundle that no longer digests to what was
      // stored is the most interesting thing this route can say, and a 500
      // would say it as "something went wrong".
      return { bundle, digestMatches };
    },
  );

  // ---- findings and remediation -------------------------------------------
  app.get('/govern/findings', { preHandler: requireGovernRead() }, async (request) => {
    const query = findingQuery.parse(request.query);
    const scope = scopeOf(request);
    return request.db(async (tx) => {
      // FINDINGS NAME PERSONS. `access_without_contract` has
      // `subjectRefType: 'person'` and `subjectRefId` is the person id;
      // `unattributable_holding` and `privileged_uncertified` carry a
      // `subjectKey` in `detail`. A tenant-wide list handed a department lead
      // the leavers of every other department.
      const admitted = scope.kind === 'tenant' ? 'all' : await personIdsInScope(tx, scope);
      const findings = await tx.governFinding.findMany({
        where: {
          ...(query.status ? { status: query.status } : {}),
          ...(query.kind ? { kind: query.kind } : {}),
          ...(query.severity ? { severity: query.severity } : {}),
        },
        // The dashboard leads with what is wrong, so the default order is by
        // severity descending and then by age, never alphabetical.
        orderBy: [{ severity: 'desc' }, { firstSeenAt: 'asc' }],
        take: query.limit,
      });
      return {
        findings:
          admitted === 'all' ? findings : findings.filter((f) => findingInScope(f, admitted)),
      };
    });
  });

  app.post(
    '/govern/findings/:id/assign',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = assignFindingBody.parse(request.body);
      await assignFinding(
        request.tenantId,
        request.session.userId,
        id,
        body.ownerPersonId,
        body.dueAt,
      );
      return reply.status(204).send();
    },
  );

  app.post(
    '/govern/findings/:id/accept',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = acceptFindingBody.parse(request.body);
      await acceptFinding(request.tenantId, request.session.userId, id, body.reason, body.until);
      return reply.status(204).send();
    },
  );

  app.get('/govern/remediation', { preHandler: requireGovernRead() }, async (request) => {
    const scope = scopeOf(request);
    return request.db(async (tx) => {
      const admitted = scope.kind === 'tenant' ? 'all' : await personIdsInScope(tx, scope);
      return {
        items: await tx.remediationItem.findMany({
          where: {
            status: { in: ['open', 'in_progress'] },
            // A remediation item is OWNED by a person, so the scope is over the
            // owner rather than over the subject: a department lead chases
            // their own department's queue.
            ...(admitted === 'all' ? {} : { ownerPersonId: { in: [...admitted] } }),
          },
          orderBy: { dueAt: 'asc' },
          take: 200,
        }),
      };
    });
  });

  app.post(
    '/govern/remediation/:id/resolve',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = resolveRemediationBody.parse(request.body);
      await resolveRemediationItem(
        request.tenantId,
        request.session.userId,
        id,
        body.status,
        body.comment,
      );
      return reply.status(204).send();
    },
  );

  // ---- orphan accounts ----------------------------------------------------
  app.get('/govern/orphans', { preHandler: requireGovernRead() }, async (request) =>
    request.db(async (tx) => ({
      proposals: await tx.accountAttribution.findMany({
        where: { status: 'proposed' },
        orderBy: [{ confidence: 'desc' }],
        take: 200,
      }),
    })),
  );

  // There is deliberately NO `POST /govern/orphans/:id/confirm`.
  //
  // It existed and threw 501 on every call: `confirmProposal` takes the
  // linking function as a parameter -- so that `boundaries.test.ts`'s
  // no-access-bearing-write assertion stays true of the Govern module -- and
  // the function supplied here threw unconditionally. The console rendered a
  // Confirm button in front of it promising that Provision's next run would
  // act on the link.
  //
  // `confirmProposal` stays in core, exported and tested: it is the half of
  // the pair a Provision slice will call once account adoption exists. What
  // does not stay is a route that cannot do what its own name says.

  app.post(
    '/govern/orphans/:id/deny',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = denyOrphanBody.parse(request.body);
      await denyProposal(request.tenantId, request.session.userId, id, body.reason);
      return reply.status(204).send();
    },
  );

  // ---- audit integrity ----------------------------------------------------
  app.get('/govern/integrity', { preHandler: requireGovernRead() }, async (request) =>
    request.db(async (tx) => {
      const anchors = await tx.auditAnchor.count({ where: { status: 'anchored' } });
      return integrityStatus(tx, anchors > 0);
    }),
  );

  app.post(
    '/govern/integrity/verify',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) =>
      // THE SIGNER, which this route did not pass. `verifyIncremental` defaults
      // it to null, `checkpointTrust` then answers `unknown_key` for a
      // legitimately signed checkpoint, the result is forced to `broken`, a
      // `critical` finding is raised and mailed, a genesis walk runs inside
      // this request -- and the recovery branch writes the new head checkpoint
      // UNSIGNED, so the scheduled run that night refuses to seed on it and
      // walks from genesis again. Pressing "Verify now" made the integrity
      // story permanently worse.
      verifyIncremental(request.tenantId, { signer: options.checkpointSigner?.() ?? null }),
  );

  app.post(
    '/govern/integrity/verify-full',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) =>
      // §17: "Full verification from genesis remains available as a separate,
      // explicitly invoked, paged job -- for an investigation, and on a slow
      // schedule." It was exported, tested and reachable from nothing, so the
      // one thing an investigation actually wants was not in the product.
      //
      // NO SIGNER PARAMETER, and that is not an omission: a full walk starts at
      // genesis and seeds on `GENESIS_HASH`, so there is no checkpoint to
      // trust or refuse. It writes an `AuditChainCheck` with `mode: 'full'` and
      // deliberately writes no checkpoint -- `verifyIncremental` remains the
      // only writer of those.
      verifyFull(request.tenantId),
  );

  // ---- dormant accounts ---------------------------------------------------
  //
  // Enqueued, not run inside the request: the first run reads the audit log in
  // pages and resolves every application assignment in the tenant.
  app.post(
    '/govern/dormancy/run',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const scheduler = options.scheduler?.() ?? null;
      if (scheduler === null) {
        throw new ProblemError(
          503,
          'scheduler-unavailable',
          'Background jobs are not running',
          'Nothing was queued. Check the API log.',
        );
      }
      await scheduler.enqueue(GOVERN_DORMANCY_JOB, governJobPayload(request.tenantId));
      return reply.status(202).send({ enqueued: GOVERN_DORMANCY_JOB });
    },
  );

  // ---- settings and classification ----------------------------------------
  app.get('/govern/settings', { preHandler: requireGovernRead() }, async (request) =>
    request.db((tx) => governSettings(tx)),
  );

  app.patch(
    '/govern/settings',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const body = governSettingsBody.parse(request.body ?? {});
      await updateGovernSettings(request.tenantId, request.session.userId, body);
      return reply.status(204).send();
    },
  );

  app.post(
    '/govern/classifications',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const body = classificationBody.parse(request.body);
      await setResourceClassification(request.tenantId, request.session.userId, body);
      return reply.status(204).send();
    },
  );

  // ---- campaigns ---------------------------------------------------------
  app.get('/govern/campaigns', { preHandler: requireGovernRead() }, async (request) => {
    const query = campaignListQuery.parse(request.query ?? {});
    return request.db(async (tx) => ({
      campaigns: await tx.campaign.findMany({
        where: { ...(query.status === undefined ? {} : { status: query.status }) },
        orderBy: [{ dueAt: 'asc' }],
        take: query.limit,
      }),
    }));
  });

  app.post(
    '/govern/campaigns',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const body = createCampaignBody.parse(request.body);
      const created = await createCampaign(request.tenantId, request.session.userId, body);
      return reply.status(201).send(created);
    },
  );

  app.get('/govern/campaigns/:id', { preHandler: requireGovernRead() }, async (request) => {
    const { id } = idParam.parse(request.params);
    const scope = scopeOf(request);
    return request.db(async (tx) => {
      const admitted = scope.kind === 'tenant' ? 'all' : await personIdsInScope(tx, scope);
      const campaign = await tx.campaign.findUniqueOrThrow({ where: { id } });
      // §12: a campaign report NEVER prints a percentage without the four
      // counts beside it, and every percentage names its denominator inline.
      // The shape is the enforcement — a caller cannot render the number
      // without having the denominator and the sentence in hand.
      return {
        campaign,
        counts: {
          total: campaign.totalItems,
          certified: campaign.certifiedItems,
          // §10's definition, and the four states that are NOT it, each on
          // their own line. A campaign that closes with 91 revoke decisions, 0
          // applied and 3 Govern cannot execute has to be able to say all
          // three numbers; one combined figure is the report §13 forbids.
          revoked: campaign.revokedItems,
          revokeDecided: campaign.revokeDecidedItems,
          dispatched: campaign.dispatchedItems,
          failed: campaign.failedItems,
          requiresChange: campaign.requiresChangeItems,
          moot: campaign.mootItems,
          undecided: campaign.undecidedItems,
          blocked: campaign.blockedItems,
        },
        coverage: {
          percent: campaign.coveragePercent,
          denominator: campaign.totalItems,
          statement: '(decided + moot) / total',
        },
        // A quality signal names a REVIEWER, and "who rubber-stamped" is at
        // least as sensitive as "who holds what". A scoped reader sees the
        // signals for the reviewers they are scoped to, and the campaign's own
        // counts above are tenant-wide facts about the campaign rather than
        // about any person.
        signals: await tx.reviewQualitySignal.findMany({
          where: {
            campaignId: id,
            ...(admitted === 'all' ? {} : { personId: { in: [...admitted] } }),
          },
        }),
      };
    });
  });

  // ---- previews ----------------------------------------------------------
  //
  // `govern.manage`, NOT `requireGovernRead()`. These three answer tenant-wide
  // questions -- how many holdings a scope covers, how many people a reviewer
  // selector resolves for, how many persons a rule would put in violation --
  // and they were admitted by `govern.read`, which is scopeable. A department
  // lead therefore got the whole tenant's counts and a sample of subject keys
  // from outside their scope, three routes below GETs that filter carefully.
  //
  // Raised rather than filtered, deliberately. All three exist to configure
  // something whose SAVE already requires `govern.manage`, and
  // `requirePermission` asks unscoped, so a scoped holder cannot save what
  // they previewed anyway. A preview filtered to one department would report
  // different numbers from the campaign the administrator then creates, which
  // is a worse answer than not offering the preview.
  app.post(
    '/govern/campaigns/preview-scope',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const body = previewScopeBody.parse(request.body);
      return previewCampaignScope(request.tenantId, body.scope, body.snapshotId);
    },
  );

  app.post(
    '/govern/campaigns/preview-reviewers',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      // "Stage: manager; 1,102 items resolve, 61 fall to the fallback, 17
      // resolve to nobody — here they are." The screen that catches an
      // unreviewable campaign before 200 people are emailed, rather than at 3am
      // on the due date. It writes no `CampaignItem` and no
      // `CampaignItemReviewer` row.
      return previewReviewerResolution(request.tenantId, previewReviewersBody.parse(request.body));
    },
  );

  app.post(
    '/govern/campaigns/:id/start',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      try {
        return await startCampaign(request.tenantId, request.session.userId, id, {
          // The link in every reviewer's email. Absent, the notification
          // renders a relative URL nobody can click from a mail client.
          publicUrl: options.publicUrl ?? '',
        });
      } catch (error) {
        // The refusals are 409s carrying their code, not 500s. A stale source
        // or an empty scope is a decision this endpoint made, and the console
        // renders the reason rather than "something went wrong".
        if (error instanceof CampaignRefusedError) {
          throw new ProblemError(409, error.code, 'Campaign refused', error.message);
        }
        throw error;
      }
    },
  );

  app.post(
    '/govern/campaigns/:id/extend',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = extendCampaignBody.parse(request.body);
      await extendCampaign(request.tenantId, request.session.userId, id, body.dueAt);
      return reply.status(204).send();
    },
  );

  app.post(
    '/govern/campaigns/:id/rebase',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = rebaseCampaignBody.parse(request.body);
      return rebaseCampaign(request.tenantId, request.session.userId, id, body.snapshotId);
    },
  );

  // ---- revocation --------------------------------------------------------
  app.post(
    '/govern/campaigns/:id/revocations',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      // WITHOUT THIS ROUTE nothing computes a batch, and §13's whole
      // "revocation is a run" machinery is unreachable from the product:
      // `POST /govern/batches/:id/confirm` would have nothing to confirm.
      return computeRevocationBatch(request.tenantId, request.session.userId, id);
    },
  );

  app.get('/govern/batches/:id', { preHandler: requireGovernRead() }, async (request) => {
    const { id } = idParam.parse(request.params);
    const scope = scopeOf(request);
    return request.db(async (tx) => {
      const admitted = scope.kind === 'tenant' ? 'all' : await personIdsInScope(tx, scope);
      const rows = await tx.revocationDispatch.findMany({
        where: { batchId: id },
        // An explicit ordinal: `createdAt` is transaction start time and every
        // row of the batch's `createMany` carries the same one.
        orderBy: { sequence: 'asc' },
      });
      // `RevocationDispatch.itemId` is a bare column with no relation, so the
      // subjects come from one grouped read rather than a join.
      const personByItem = new Map<string, string | null>(
        admitted === 'all'
          ? []
          : (
              await tx.campaignItem.findMany({
                where: {
                  id: { in: rows.map((r) => r.itemId).filter((x): x is string => x !== null) },
                },
                select: { id: true, personId: true },
              })
            ).map((item) => [item.id, item.personId]),
      );
      // EVERY DISPATCH ROW NAMES A PERSON, in `holdingDescriptor.subjectKey`
      // and on its campaign item. A tenant-wide list here would hand a
      // department lead the revocation list of every other department, which
      // is the same failure the findings list was fixed for.
      const visible =
        admitted === 'all'
          ? rows
          : rows.filter((row) => {
              const personId = row.itemId === null ? null : personByItem.get(row.itemId);
              // A row whose subject cannot be resolved is WITHHELD from a
              // scoped reader rather than shown: the safe direction here is
              // the opposite of the findings list's, because a dispatch row
              // always has a subject and a missing one means the item was
              // deleted, not that the row is about nobody.
              return personId != null && admitted.has(personId);
            });
      return {
        batch: await tx.revocationBatch.findUniqueOrThrow({ where: { id } }),
        dispatches: visible,
        // NAMED, not silently dropped. The batch's own counts are tenant-wide,
        // so a scoped reader seeing 40 rows under a header saying 342 would
        // read the difference as a bug rather than as a boundary.
        withheldOutOfScope: rows.length - visible.length,
      };
    });
  });

  app.post(
    '/govern/batches/:id/confirm',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = confirmBatchBody.parse(request.body);
      // `autoApply` does not exist for a batch. Confirmation is per batch,
      // explicit, and the confirming user is recorded. `confirmed` is a
      // REQUIRED field of the body rather than a default, so a batch the guard
      // flagged cannot be waved through by a caller who did not read the reason.
      try {
        return await confirmRevocationBatch(request.tenantId, request.session.userId, id, {
          confirmed: body.confirmed,
        });
      } catch (error) {
        if (error instanceof RevocationRefusedError) {
          throw new ProblemError(409, error.code, 'Revocation refused', error.message);
        }
        throw error;
      }
    },
  );

  app.post(
    '/govern/dispatches/:id/skip',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = skipDispatchBody.parse(request.body);
      await skipDispatch(request.tenantId, request.session.userId, id, body.reason);
      return reply.status(204).send();
    },
  );

  // ---- segregation of duties ---------------------------------------------
  app.get('/govern/sod/functions', { preHandler: requireGovernRead() }, async (request) =>
    request.db(async (tx) => ({
      functions: await tx.businessFunction.findMany({
        include: { resources: true },
        orderBy: { name: 'asc' },
      }),
    })),
  );

  app.post(
    '/govern/sod/functions',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const body = businessFunctionBody.parse(request.body);
      const created = await upsertBusinessFunction(request.tenantId, request.session.userId, body);
      return reply.status(201).send(created);
    },
  );

  app.get('/govern/sod/rules', { preHandler: requireGovernRead() }, async (request) =>
    request.db(async (tx) => ({
      rules: await tx.sodRule.findMany({
        include: { functionA: true, functionB: true },
        orderBy: { name: 'asc' },
      }),
    })),
  );

  app.post(
    '/govern/sod/rules',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const body = sodRuleBody.parse(request.body);
      const created = await upsertSodRule(request.tenantId, request.session.userId, body);
      return reply.status(201).send(created);
    },
  );

  app.post(
    '/govern/sod/rules/preview',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    // BEFORE it is saved. A rule that would fire against 400 people is a
    // configuration error, and the person with the console open is who should
    // see it, at that moment — not the 400 people, six hours later.
    async (request) =>
      previewSodRuleImpact(request.tenantId, sodRulePreviewBody.parse(request.body)),
  );

  app.get('/govern/sod/violations', { preHandler: requireGovernRead() }, async (request) => {
    const query = violationQuery.parse(request.query ?? {});
    const scope = scopeOf(request);
    return request.db(async (tx) => {
      // A violation names a person, so the org-unit scope applies here exactly
      // as it does to the findings list (§21).
      const admitted = scope.kind === 'tenant' ? 'all' : await personIdsInScope(tx, scope);
      return {
        violations: await tx.sodViolation.findMany({
          where: {
            status: query.status ?? 'open',
            ...(admitted === 'all' ? {} : { personId: { in: [...admitted] } }),
          },
          include: { rule: { select: { id: true, name: true, rationale: true } } },
          orderBy: [{ severity: 'desc' }, { firstSeenAt: 'asc' }],
          take: query.limit,
        }),
      };
    });
  });

  app.post(
    '/govern/sod/violations/:id/except',
    // Requesting an exception is not accepting one. This opens a request; the
    // decision below is a different permission entirely.
    { preHandler: requireGovernRead() },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = requestExceptionBody.parse(request.body);
      // The RULE and the PERSON come from the violation rather than from the
      // body. A caller who could name them would be able to raise an exception
      // against a rule for a person whose violation is somebody else's.
      const violation = await request.db((tx) =>
        tx.sodViolation.findUniqueOrThrow({
          where: { id },
          select: { ruleId: true, personId: true },
        }),
      );
      const scope = scopeOf(request);
      if (scope.kind !== 'tenant') {
        // §21 on every read path, and this route reads: it resolves the rule
        // and the person off a violation the caller named by id. Without this,
        // a department lead could raise -- and disclose the existence of -- an
        // exception against somebody in another department's violation.
        //
        // 404, not 403, for the reason the person report gives: a 403 confirms
        // the violation exists, and the existence of a violation about
        // somebody in another department is itself information.
        const admitted = await request.db((tx) => personIdsInScope(tx, scope));
        if (admitted !== 'all' && !admitted.has(violation.personId)) {
          throw new ProblemError(404, 'not-found', 'Not found');
        }
      }

      try {
        const created = await requestSodException(request.tenantId, request.session.userId, {
          ruleId: violation.ruleId,
          personId: violation.personId,
          violationId: id,
          ...body,
        });
        return reply.status(201).send(created);
      } catch (error) {
        if (error instanceof ExceptionRefusedError) {
          throw new ProblemError(409, error.code, 'Exception refused', error.message);
        }
        throw error;
      }
    },
  );

  app.post(
    '/govern/sod/exceptions/:id/decide',
    // NOT govern.manage. Administering the governance module and accepting the
    // organization's risk are different jobs, and a product that conflates them
    // hands risk acceptance to whoever configures the software.
    { preHandler: requirePermission(PERMISSIONS.GOVERN_ACCEPT_RISK) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = decideExceptionBody.parse(request.body);
      try {
        await decideSodException(
          request.tenantId,
          request.session.userId,
          id,
          body.decision,
          body.comment,
        );
      } catch (error) {
        if (error instanceof ExceptionRefusedError) {
          throw new ProblemError(409, error.code, 'Exception refused', error.message);
        }
        throw error;
      }
      return reply.status(204).send();
    },
  );

  app.post(
    '/govern/sod/exceptions/:id/revoke',
    // `govern.read` at the gate and the AUTHORITY DECIDED IN THE SERVICE.
    //
    // §15 admits "an approver or the rule owner", and the rule owner is the
    // owner of a business function -- who need not hold `govern.accept_risk` at
    // all. A `requirePermission` gate here would 403 them before the service
    // could recognise them, and a gate that admits everybody with `govern.read`
    // would be no gate; the service refuses anyone who is not an acceptor, the
    // approver, or the rule owner.
    { preHandler: requireGovernRead() },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = revokeExceptionBody.parse(request.body);
      try {
        await revokeSodException(request.tenantId, request.session.userId, id, body.reason);
      } catch (error) {
        if (error instanceof ExceptionRefusedError) {
          throw new ProblemError(
            error.code === 'not_an_acceptor' ? 403 : 409,
            error.code,
            'Exception refused',
            error.message,
          );
        }
        throw error;
      }
      return reply.status(204).send();
    },
  );

  app.get('/govern/sod/graph', { preHandler: requireGovernRead() }, async (request) => {
    const query = graphQuery.parse(request.query ?? {});
    const scope = scopeOf(request);
    // A READ of what the nightly job found, never a detection run. Detecting
    // from a GET would write findings as a side effect of somebody opening a
    // screen, and two people with the screen open would each write them.
    return request.db(async (tx) => {
      const admitted = scope.kind === 'tenant' ? 'all' : await personIdsInScope(tx, scope);
      const findings = await tx.governFinding.findMany({
        where: {
          kind: {
            in: [
              'approval_reciprocity',
              'sod_laundering',
              'no_human_decision',
              'unmergeable_actor',
            ],
          },
          status: { in: ['open', 'accepted'] },
        },
        orderBy: [{ severity: 'desc' }, { firstSeenAt: 'asc' }],
        take: query.limit,
      });
      // Every one of these four kinds names people — a pair, a cycle, a
      // beneficiary, an account — so the same subtraction applies as to the
      // findings list.
      return {
        findings:
          admitted === 'all' ? findings : findings.filter((f) => findingInScope(f, admitted)),
      };
    });
  });
}
