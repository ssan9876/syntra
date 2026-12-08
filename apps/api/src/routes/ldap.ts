import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  appPasswordCreateRequest,
  idParam,
  ldapConfigRequest,
  type AppPasswordCreated,
  type AppPasswordView,
  type LdapBindActivityResponse,
  type LdapConfigResponse,
} from '@syntra/contracts';
import {
  APP_PASSWORD_APPLICATION_TYPES,
  AppPasswordError,
  DEFAULT_LDAP_ATTRIBUTE_MAPPING,
  LdapConfigError,
  PERMISSIONS,
  STEP_UP_MAX_AGE_MS,
  createAppPassword,
  defaultBaseDn,
  findApplication,
  findLdapConfig,
  isApplicationAssigned,
  isLdapBaseDnTaken,
  isRecentSecondFactor,
  listAppPasswords,
  listLdapBindBlocks,
  listRecentLdapBinds,
  prepareAppPassword,
  recordEvent,
  resolveApplicationIdsForUser,
  revokeAppPassword,
  setLdapPrimaryPasswordAllowed,
  upsertLdapConfig,
  type AppPasswordSummary,
  type LdapConfigView,
} from '@syntra/core';
import { escapeDnValue, tryNormalizeDn } from '@syntra/protocols/ldap';
import { ProblemError } from '../plugins/problem-json.js';
import { requirePermission } from '../plugins/require-permission.js';
import { requireSession } from '../plugins/require-session.js';
import { requireRecentElevation } from '../plugins/step-up.js';

export const appPasswordParams = z.object({ id: z.string().uuid(), appPasswordId: z.string().uuid() });

function view(row: AppPasswordSummary): AppPasswordView {
  return {
    id: row.id,
    name: row.name,
    applicationId: row.applicationId,
    applicationName: row.applicationName,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

function configResponse(config: LdapConfigView): LdapConfigResponse {
  return {
    ...config,
    personBindDn: `uid={login},ou=people,${config.baseDn}`,
    serviceBindDn: `uid={login},ou=services,${config.baseDn}`,
  };
}

function bindDn(login: string, kind: 'person' | 'service', baseDn: string): string {
  return `uid=${escapeDnValue(login)},ou=${kind === 'person' ? 'people' : 'services'},${baseDn}`;
}

function appPasswordProblem(err: unknown): never {
  if (err instanceof AppPasswordError) {
    if (err.code === 'not_found') throw new ProblemError(404, 'not-found', 'App password not found');
    const path = err.code === 'invalid_name' ? 'name' : err.code === 'invalid_expiry' ? 'expiresAt' : 'applicationId';
    const title = err.code === 'too_many' ? 'Too many app passwords' : 'App password not created';
    throw new ProblemError(422, 'app-password-refused', title, err.message, { errors: [{ path, message: err.code }] });
  }
  throw err;
}

/** Creates one, outside a transaction for the hash, and returns it with its plain value once. */
async function create(
  request: FastifyRequest,
  userId: string,
  body: z.output<typeof appPasswordCreateRequest>,
  createdBy: string,
): Promise<AppPasswordCreated> {
  const { password, publicId, hash } = await prepareAppPassword();
  return request.db(async (tx) => {
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { login: true, kind: true } });
    const config = await findLdapConfig(tx, body.applicationId);
    const radius = config ? null : await tx.radiusConfig.findUnique({ where: { applicationId: body.applicationId }, select: { id: true } });
    if (!config && !radius) {
      throw new ProblemError(422, 'app-password-refused', 'App password not created', 'Application is not an LDAP or RADIUS application.', {
        errors: [{ path: 'applicationId', message: 'not_ldap_application' }],
      });
    }
    const row = await createAppPassword(tx, {
      userId,
      applicationId: body.applicationId,
      name: body.name,
      publicId,
      hash,
      expiresAt: body.expiresAt === null ? null : new Date(body.expiresAt),
      createdBy,
    }).catch(appPasswordProblem);
    return {
      ...view(row),
      password,
      bindDn: config ? bindDn(user.login, user.kind === 'service' ? 'service' : 'person', config.baseDn) : null,
      userName: user.login,
    };
  });
}

const APP_PASSWORD_STEP_UP = {
  action: 'app_password.created',
  targetType: 'AppPassword',
  targetId: null,
  doing: 'Creating an app password',
} as const;

/**
 * The portal's step-up for making an app password: a sign-in that presented
 * a second factor within `STEP_UP_MAX_AGE_MS` (or a recent elevation). The
 * console uses `requireRecentElevation`, the same check as backups and
 * updates. Both refusals are audited and answered `step-up-required`.
 */
async function requirePortalStepUp(request: FastifyRequest): Promise<void> {
  if (!request.session.viaToken && isRecentSecondFactor(request.session)) return;
  await request.db((tx) =>
    recordEvent(tx, {
      actorUserId: request.session.userId,
      action: APP_PASSWORD_STEP_UP.action,
      targetType: APP_PASSWORD_STEP_UP.targetType,
      targetId: null,
      outcome: 'failure',
      sourceIp: request.ip,
      payload: { reason: 'step_up_required' },
    }),
  );
  throw new ProblemError(
    403,
    'step-up-required',
    'Confirm it is you first',
    `Creating an app password needs a sign-in with a second factor from the last ${STEP_UP_MAX_AGE_MS / 60_000} minutes. Sign in again, then retry.`,
  );
}

/** LDAP application settings, and app passwords for service accounts. */
export async function registerAdminLdapRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));
  const manage = { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) };
  const read = { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) };
  const tokens = { preHandler: requirePermission(PERMISSIONS.TOKEN_MANAGE) };
  const audit = { preHandler: requirePermission(PERMISSIONS.AUDIT_READ) };

  const requireLdapApplication = async (request: FastifyRequest, id: string) => {
    const application = await request.db((tx) => findApplication(tx, id));
    if (!application) throw new ProblemError(404, 'not-found', 'No such application');
    if (application.type !== 'ldap') {
      throw new ProblemError(409, 'wrong-application-type', 'That application is not an LDAP application');
    }
    return application;
  };

  app.get('/applications/:id/ldap', read, async (request) => {
    const { id } = idParam.parse(request.params);
    await requireLdapApplication(request, id);
    const config = await request.db((tx) => findLdapConfig(tx, id));
    if (!config) throw new ProblemError(404, 'not-found', 'Not configured');
    return configResponse(config);
  });

  app.put('/applications/:id/ldap', manage, async (request) => {
    const { id } = idParam.parse(request.params);
    const body = ldapConfigRequest.parse(request.body);
    const application = await requireLdapApplication(request, id);
    const existing = await request.db((tx) => findLdapConfig(tx, id));

    let baseDn = body.baseDn ?? existing?.baseDn;
    if (baseDn === undefined) {
      // First save without a base DN: the tenant-wide default, or one under
      // it when another application already holds that.
      const tenant = await request.db((tx) => tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId }, select: { slug: true } }));
      const candidates = [defaultBaseDn(tenant.slug, application.slug, () => false), defaultBaseDn(tenant.slug, application.slug, () => true)];
      const free: boolean[] = [];
      for (const dn of candidates) free.push(!(await isLdapBaseDnTaken(tryNormalizeDn(dn)!, id)));
      baseDn = free[0] ? candidates[0]! : candidates[1]!;
    }
    const normalized = tryNormalizeDn(baseDn);
    if (normalized === null || normalized === '') {
      throw new ProblemError(422, 'invalid-ldap-config', 'Base DN not valid', `${baseDn} is not a DN.`, {
        errors: [{ path: 'baseDn', message: 'invalid_dn' }],
      });
    }
    if (await isLdapBaseDnTaken(normalized, id)) {
      throw new ProblemError(409, 'ldap-base-dn-taken', 'Base DN in use', `Base DN ${baseDn} is already in use.`, {
        errors: [{ path: 'baseDn', message: 'taken' }],
      });
    }

    return request.db(async (tx) => {
      const saved = await upsertLdapConfig(tx, id, {
        baseDn,
        baseDnNormalized: normalized,
        attributeMapping: body.attributeMapping ?? existing?.attributeMapping ?? DEFAULT_LDAP_ATTRIBUTE_MAPPING,
      }).catch((err: unknown) => {
        if (err instanceof LdapConfigError) {
          throw new ProblemError(422, 'invalid-ldap-config', 'LDAP settings not saved', err.message, {
            errors: [{ path: err.field, message: err.message }],
          });
        }
        throw err;
      });
      const primaryPasswordAllowed = body.primaryPasswordAllowed ?? existing?.primaryPasswordAllowed ?? false;
      await setLdapPrimaryPasswordAllowed(tx, id, primaryPasswordAllowed);
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.ldap_configured',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { baseDn, attributeMapping: saved.attributeMapping, primaryPasswordAllowed },
      });
      return configResponse({ ...saved, primaryPasswordAllowed });
    });
  });

  // Read from the audit log, so it needs what reading the audit log needs.
  app.get('/applications/:id/ldap/activity', audit, async (request): Promise<LdapBindActivityResponse> => {
    const { id } = idParam.parse(request.params);
    await requireLdapApplication(request, id);
    return request.db(async (tx) => {
      const recentBinds = await listRecentLdapBinds(tx, id);
      const blocked = await listLdapBindBlocks(tx, id, new Date());
      return {
        recentBinds: recentBinds.map((bind) => ({ ...bind, occurredAt: bind.occurredAt.toISOString() })),
        blocked: blocked.map((block) => ({ ...block, blockedUntil: block.blockedUntil.toISOString() })),
      };
    });
  });

  app.get('/users/:id/app-passwords', tokens, async (request) => {
    const { id } = idParam.parse(request.params);
    const rows = await request.db((tx) => listAppPasswords(tx, id));
    return { appPasswords: rows.map(view) };
  });

  // Service accounts only. A person makes their own in the portal, where
  // the password is shown to the person who will type it.
  app.post('/users/:id/app-passwords', tokens, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const body = appPasswordCreateRequest.parse(request.body);
    await requireRecentElevation(request, APP_PASSWORD_STEP_UP);
    const account = await request.db((tx) => tx.user.findUnique({ where: { id }, select: { kind: true } }));
    if (!account) throw new ProblemError(404, 'not-found', 'User not found');
    if (account.kind !== 'service') {
      throw new ProblemError(409, 'not-a-service-account', 'Not a service account', 'People create their own app passwords in the portal.');
    }
    return reply.code(201).send(await create(request, id, body, request.session.userId));
  });

  app.delete('/users/:id/app-passwords/:appPasswordId', tokens, async (request, reply) => {
    const { id, appPasswordId } = appPasswordParams.parse(request.params);
    await request
      .db((tx) => revokeAppPassword(tx, { id: appPasswordId, userId: id, actorUserId: request.session.userId }))
      .catch(appPasswordProblem);
    return reply.code(204).send();
  });
}

/** A person's own app passwords. */
export async function registerPortalAppPasswordRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireSession('portal'));

  app.get('/app-passwords', async (request) => {
    const userId = request.session.userId;
    return request.db(async (tx) => {
      const rows = await listAppPasswords(tx, userId);
      // By id rather than through the portal's tiles: a hidden application
      // is still assigned, and an LDAP application is often hidden.
      const ids = await resolveApplicationIdsForUser(tx, userId);
      const applications = await tx.application.findMany({
        where: { id: { in: [...ids] }, type: { in: [...APP_PASSWORD_APPLICATION_TYPES] }, status: 'active' },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      });
      return {
        appPasswords: rows.map(view),
        applications: applications.map((a) => ({ id: a.id, name: a.name })),
      };
    });
  });

  app.post('/app-passwords', async (request, reply) => {
    const userId = request.session.userId;
    const body = appPasswordCreateRequest.parse(request.body);
    await requirePortalStepUp(request);
    const assigned = await request.db(async (tx) => {
      const application = await findApplication(tx, body.applicationId);
      return (
        application !== null &&
        APP_PASSWORD_APPLICATION_TYPES.includes(application.type) &&
        (await isApplicationAssigned(tx, userId, body.applicationId))
      );
    });
    if (!assigned) {
      throw new ProblemError(422, 'app-password-refused', 'App password not created', 'You are not assigned to that LDAP or RADIUS application.', {
        errors: [{ path: 'applicationId', message: 'not_assigned' }],
      });
    }
    return reply.code(201).send(await create(request, userId, body, userId));
  });

  app.delete('/app-passwords/:id', async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const userId = request.session.userId;
    await request.db((tx) => revokeAppPassword(tx, { id, userId, actorUserId: userId })).catch(appPasswordProblem);
    return reply.code(204).send();
  });
}
