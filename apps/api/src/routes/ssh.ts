import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  idParam,
  sshCaRotateRequest,
  sshCertificateRequest,
  sshConfigRequest,
  type PortalSshResponse,
  type SshCaResponse,
  type SshCertificateIssued,
  type SshCertificateListResponse,
  type SshCertificateView,
  type SshConfigResponse,
  type SshServerTokenResponse,
} from '@syntra/contracts';
import {
  DEFAULT_SSH_CONFIG,
  PERMISSIONS,
  SshCertificateError,
  SshConfigError,
  STEP_UP_MAX_AGE_MS,
  authorize,
  ensureSshCa,
  findApplication,
  findSshConfig,
  isApplicationAssigned,
  isRecentSecondFactor,
  issueSshCertificate,
  listSshCaKeys,
  listUnexpiredSshCertificates,
  principalsFor,
  recordEvent,
  resolveApplicationIdsForUser,
  revokeLapsedSshCertificates,
  revokeSshCertificate,
  rotateSshCa,
  rotateSshServerToken,
  sshdConfigLines,
  sshRevokedKeys,
  upsertSshConfig,
  verifySshServerToken,
  SSH_SERVER_TOKEN_PREFIX,
  type MasterKeyProvider,
  type SshCertificateSummary,
  type SshConfigView,
} from '@syntra/core';
import { clientFacts } from '../plugins/client-facts.js';
import { ProblemError } from '../plugins/problem-json.js';
import { authRateLimit } from '../plugins/rate-limit.js';
import { requirePermission } from '../plugins/require-permission.js';
import { requireSession } from '../plugins/require-session.js';
import { requireRecentElevation } from '../plugins/step-up.js';
import { tenantProtocolIdentity } from './protocol-identity.js';
import { tenantRelyingParty } from './relying-party.js';

export interface SshRouteOptions {
  keyProvider: MasterKeyProvider;
  publicUrl: string;
  authRateLimitMax: number;
  authRateLimitTenantMax: number;
}

export const sshCertificateParams = z.object({ id: z.string().uuid(), certificateId: z.string().uuid() });

function certificateView(row: SshCertificateSummary): SshCertificateView {
  return {
    id: row.id,
    applicationId: row.applicationId,
    applicationName: row.applicationName,
    login: row.login,
    serial: row.serial.toString(),
    keyId: row.keyId,
    principals: row.principals,
    validAfter: row.validAfter.toISOString(),
    validBefore: row.validBefore.toISOString(),
    publicKeyType: row.publicKeyType,
    publicKeyFingerprint: row.publicKeyFingerprint,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    revokedReason: (row.revokedReason as SshCertificateView['revokedReason']) ?? null,
  };
}

/** The `sshd_config` lines for one application's servers. */
function applicationSshdConfig(config: SshConfigView, slug: string): string[] {
  const [trusted, revoked] = sshdConfigLines();
  // With the default `{login}@{application}`, the login a person asks for
  // must carry this application's name. Otherwise a principals file per login.
  const scoped = config.principalTemplates.some((t) => t.endsWith('@{application}'));
  return scoped
    ? [trusted!, revoked!, `AuthorizedPrincipalsCommand /bin/echo %u@${slug}`, 'AuthorizedPrincipalsCommandUser nobody']
    : [trusted!, revoked!, 'AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u'];
}

async function tenantBase(request: FastifyRequest, publicUrl: string): Promise<string> {
  const tenant = await request.db((tx) =>
    tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId }, select: { primaryDomain: true } }),
  );
  return tenantProtocolIdentity(tenant, publicUrl).base;
}

function configProblem(err: unknown): never {
  if (err instanceof SshConfigError) {
    throw new ProblemError(422, 'invalid-ssh-config', 'SSH settings not saved', err.message, {
      errors: [{ path: err.field, message: err.message }],
    });
  }
  throw err;
}

const SERVER_TOKEN_STEP_UP = {
  action: 'ssh.server_token_created',
  targetType: 'Application',
  doing: 'Making a server token',
} as const;

const CA_ROTATE_STEP_UP = {
  action: 'ssh_ca.rotated',
  targetType: 'SigningKey',
  targetId: null,
  doing: 'Rotating the SSH CA',
} as const;

/** SSH application settings, the tenant's SSH CA, and people's certificates. */
export async function registerAdminSshRoutes(app: FastifyInstance, options: SshRouteOptions): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));
  const read = { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) };
  const manage = { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) };
  const tenantManage = { preHandler: requirePermission(PERMISSIONS.TENANT_MANAGE) };

  const requireSshApplication = async (request: FastifyRequest, id: string) => {
    const application = await request.db((tx) => findApplication(tx, id));
    if (!application) throw new ProblemError(404, 'not-found', 'No such application');
    if (application.type !== 'ssh') {
      throw new ProblemError(409, 'wrong-application-type', 'That application is not an SSH application');
    }
    return application;
  };

  const configResponse = async (request: FastifyRequest, config: SshConfigView, slug: string): Promise<SshConfigResponse> => {
    const base = await tenantBase(request, options.publicUrl);
    return {
      ...config,
      serverTokenCreatedAt: config.serverTokenCreatedAt?.toISOString() ?? null,
      sshdConfig: applicationSshdConfig(config, slug),
      revokedKeysUrl: `${base}/ssh/applications/${config.applicationId}/revoked-keys`,
      caKeysUrl: `${base}/ssh/applications/${config.applicationId}/ca-keys`,
    };
  };

  app.get('/applications/:id/ssh', read, async (request) => {
    const { id } = idParam.parse(request.params);
    const application = await requireSshApplication(request, id);
    const config = await request.db((tx) => findSshConfig(tx, id));
    if (!config) throw new ProblemError(404, 'not-found', 'Not configured');
    return configResponse(request, config, application.slug);
  });

  app.put('/applications/:id/ssh', manage, async (request) => {
    const { id } = idParam.parse(request.params);
    const body = sshConfigRequest.parse(request.body);
    const application = await requireSshApplication(request, id);
    const saved = await request.db(async (tx) => {
      const existing = await findSshConfig(tx, id);
      const { applicationId: _a, serverTokenCreatedAt: _s, ...current } = existing ?? { ...DEFAULT_SSH_CONFIG, applicationId: id, serverTokenCreatedAt: null };
      const changes = Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
      const next = await upsertSshConfig(tx, id, { ...current, ...changes }).catch(configProblem);
      const { serverTokenCreatedAt: _t, ...settings } = next;
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.ssh_configured',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { ...settings },
      });
      return next;
    });
    return configResponse(request, saved, application.slug);
  });

  // The server token is a credential: made from a fresh elevation, shown once.
  app.post('/applications/:id/ssh/server-token', manage, async (request, reply): Promise<SshServerTokenResponse> => {
    const { id } = idParam.parse(request.params);
    await requireSshApplication(request, id);
    await requireRecentElevation(request, { ...SERVER_TOKEN_STEP_UP, targetId: id });
    const now = new Date();
    const token = await request.db(async (tx) => {
      if (!(await findSshConfig(tx, id))) throw new ProblemError(404, 'not-found', 'Not configured');
      const value = await rotateSshServerToken(tx, id, now);
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: SERVER_TOKEN_STEP_UP.action,
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: {},
      });
      return value;
    });
    reply.code(201);
    return { token, createdAt: now.toISOString() };
  });

  app.get('/ssh/ca', read, async (request): Promise<SshCaResponse> => {
    const keys = await request.db((tx) => listSshCaKeys(tx));
    return {
      keys: keys.map((k) => ({
        kid: k.kid,
        status: k.status,
        publicKey: k.publicKeyLine,
        createdAt: k.createdAt.toISOString(),
        trustedUntil: k.status === 'outgoing' ? k.notAfter.toISOString() : null,
      })),
      trustedUserCaKeys: keys.map((k) => `${k.publicKeyLine}\n`).join(''),
      sshdConfig: sshdConfigLines(),
    };
  });

  // Makes the CA before the first certificate, so servers can trust it first.
  app.post('/ssh/ca', manage, async (request, reply) => {
    await ensureSshCa(request.tenantId, options.keyProvider);
    reply.code(204).send();
  });

  app.post('/ssh/ca/rotate', tenantManage, async (request) => {
    const body = sshCaRotateRequest.parse(request.body ?? {});
    await requireRecentElevation(request, CA_ROTATE_STEP_UP);
    const { incoming, outgoing } = await rotateSshCa(request.tenantId, options.keyProvider, {
      overlapMs: body.overlapDays * 24 * 60 * 60 * 1000,
      actorUserId: request.session.userId,
      sourceIp: request.ip,
    });
    return { kid: incoming.kid, outgoingKid: outgoing?.kid ?? null };
  });

  app.get('/users/:id/ssh-certificates', read, async (request): Promise<SshCertificateListResponse> => {
    const { id } = idParam.parse(request.params);
    const rows = await request.db(async (tx) => {
      await revokeLapsedSshCertificates(tx, { userId: id });
      return listUnexpiredSshCertificates(tx, { userId: id });
    });
    return { certificates: rows.map(certificateView) };
  });

  app.delete('/users/:id/ssh-certificates/:certificateId', manage, async (request, reply) => {
    const { id, certificateId } = sshCertificateParams.parse(request.params);
    await request
      .db((tx) => revokeSshCertificate(tx, { id: certificateId, userId: id, actorUserId: request.session.userId, sourceIp: request.ip }))
      .catch((err: unknown) => {
        if (err instanceof SshCertificateError) throw new ProblemError(404, 'not-found', 'Certificate not found');
        throw err;
      });
    reply.code(204).send();
  });
}

/** Asks for a second factor from the last 10 minutes, and audits the refusal. */
async function requireFreshFactor(request: FastifyRequest, applicationId: string): Promise<void> {
  if (isRecentSecondFactor(request.session)) return;
  await request.db((tx) =>
    recordEvent(tx, {
      actorUserId: request.session.userId,
      action: 'ssh.certificate_issued',
      targetType: 'Application',
      targetId: applicationId,
      outcome: 'failure',
      sourceIp: request.ip,
      payload: { reason: 'step_up_required' },
    }),
  );
  throw new ProblemError(
    403,
    'step-up-required',
    'Confirm it is you first',
    `This application needs a sign-in with a second factor from the last ${STEP_UP_MAX_AGE_MS / 60_000} minutes. Sign in again, then retry.`,
  );
}

const ISSUE_PROBLEMS: Record<SshCertificateError['code'], [number, string, string]> = {
  invalid_key: [422, 'invalid-ssh-public-key', 'Public key not accepted'],
  not_ssh_application: [403, 'not-assigned', 'Not available to you'],
  not_assigned: [403, 'not-assigned', 'Not available to you'],
  user_inactive: [403, 'not-assigned', 'Not available to you'],
  no_principals: [422, 'no-ssh-principals', 'No principals for you'],
  not_found: [404, 'not-found', 'Certificate not found'],
};

/** A person's own certificates, and issuing one. */
export async function registerPortalSshRoutes(app: FastifyInstance, options: SshRouteOptions): Promise<void> {
  app.addHook('preHandler', requireSession('portal'));

  app.get('/ssh', async (request): Promise<PortalSshResponse> => {
    const userId = request.session.userId;
    return request.db(async (tx) => {
      const ids = await resolveApplicationIdsForUser(tx, userId);
      const applications = await tx.application.findMany({
        where: { id: { in: [...ids] }, type: 'ssh', status: 'active', sshConfig: { isNot: null } },
        select: { id: true, name: true, slug: true, sshConfig: true },
        orderBy: { name: 'asc' },
      });
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { login: true, email: true, personId: true } });
      const person = user.personId
        ? await tx.person.findUnique({ where: { id: user.personId }, select: { externalId: true } })
        : null;
      await revokeLapsedSshCertificates(tx, { userId });
      const certificates = await listUnexpiredSshCertificates(tx, { userId });
      return {
        applications: applications.map((a) => ({
          id: a.id,
          name: a.name,
          maxLifetimeMinutes: a.sshConfig!.maxLifetimeMinutes,
          requireFreshFactor: a.sshConfig!.requireFreshFactor,
          principals: principalsFor(a.sshConfig!, {
            login: user.login,
            email: user.email,
            externalId: person?.externalId ?? null,
            application: a.slug,
          }),
        })),
        certificates: certificates.map(certificateView),
      };
    });
  });

  app.post(
    '/ssh/certificates',
    {
      // Issues a credential: limited like a launch or a sign-in.
      ...authRateLimit(app, { perAddress: options.authRateLimitMax, perTenant: options.authRateLimitTenantMax }, 'ssh-issue'),
    },
    async (request, reply) => {
      const body = sshCertificateRequest.parse(request.body);
      const { userId, sessionId } = request.session;
      const id = body.applicationId;

      const found = await request.db(async (tx) => {
        const application = await findApplication(tx, id);
        const config = await findSshConfig(tx, id);
        const assigned = await isApplicationAssigned(tx, userId, id);
        return application?.type === 'ssh' && config && assigned ? config : null;
      });
      // An unknown application and an unassigned one read the same.
      if (!found) throw new ProblemError(403, 'not-assigned', 'Not available to you');

      if (found.requireFreshFactor) await requireFreshFactor(request, id);

      // The sign-in policy for this application, as for a launch: a rule
      // naming it may ask for a factor, or refuse.
      const tenant = await request.db((tx) => tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }));
      const decision = await authorize(request.tenantId, {
        kind: 'primary',
        principal: { kind: 'session', userId, sessionId },
        applicationId: id,
        sourceIp: request.ip,
        client: clientFacts(request),
        relyingParty: tenantRelyingParty(tenant, options.publicUrl),
        scope: 'portal',
      });
      if (decision.status === 'deny') throw new ProblemError(403, 'not-assigned', 'Not available to you');
      if (decision.status === 'challenge') {
        return {
          status: 'challenge' as const,
          attemptToken: decision.attemptToken,
          expiresAt: decision.expiresAt.toISOString(),
          acceptableFactors: decision.acceptableFactors,
        };
      }
      if (decision.status === 'enrol') {
        return {
          status: 'enrol' as const,
          attemptToken: decision.attemptToken,
          expiresAt: decision.expiresAt.toISOString(),
          enrollableFactors: decision.enrollableFactors,
        };
      }
      if (decision.status !== 'allow') throw new ProblemError(403, 'not-assigned', 'Not available to you');

      try {
        const issued = await issueSshCertificate(request.tenantId, options.keyProvider, {
          userId,
          applicationId: id,
          publicKey: body.publicKey,
          lifetimeMinutes: body.lifetimeMinutes,
          sourceIp: request.ip,
        });
        const application = await request.db((tx) => findApplication(tx, id));
        const response: SshCertificateIssued = {
          id: issued.id,
          applicationId: id,
          applicationName: application?.name ?? '',
          login: issued.keyId.slice(0, issued.keyId.lastIndexOf(':')),
          serial: issued.serial.toString(),
          keyId: issued.keyId,
          principals: issued.principals,
          validAfter: issued.validAfter.toISOString(),
          validBefore: issued.validBefore.toISOString(),
          publicKeyType: issued.publicKeyType,
          publicKeyFingerprint: issued.publicKeyFingerprint,
          createdAt: new Date().toISOString(),
          revokedAt: null,
          revokedReason: null,
          certificate: issued.certificate,
          limitedByAccessEnd: issued.limitedByAccessEnd,
        };
        reply.code(201);
        return { status: 'issued' as const, ...response };
      } catch (err) {
        if (!(err instanceof SshCertificateError)) throw err;
        const [status, kind, title] = ISSUE_PROBLEMS[err.code];
        throw new ProblemError(
          status,
          kind,
          title,
          err.code === 'invalid_key' || err.code === 'no_principals' ? err.message : undefined,
          err.code === 'invalid_key' ? { errors: [{ path: 'publicKey', message: err.keyCode ?? 'invalid' }] } : undefined,
        );
      }
    },
  );

  app.delete('/ssh/certificates/:id', async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const userId = request.session.userId;
    await request
      .db((tx) => revokeSshCertificate(tx, { id, userId, actorUserId: userId, sourceIp: request.ip }))
      .catch((err: unknown) => {
        if (err instanceof SshCertificateError) throw new ProblemError(404, 'not-found', 'Certificate not found');
        throw err;
      });
    reply.code(204).send();
  });
}

/**
 * What an SSH application's servers fetch on a timer, with the application's
 * server token: the tenant's revoked keys (a binary KRL for `RevokedKeys`)
 * and the CA keys to trust (for `TrustedUserCAKeys`).
 */
export async function registerSshServerRoutes(app: FastifyInstance, options: SshRouteOptions): Promise<void> {
  const limited = authRateLimit(app, { perAddress: options.authRateLimitMax, perTenant: options.authRateLimitTenantMax }, 'ssh-server');

  const authenticate = async (request: FastifyRequest): Promise<void> => {
    const { id } = idParam.parse(request.params);
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const ok =
      token.startsWith(SSH_SERVER_TOKEN_PREFIX) &&
      (await request.db(async (tx) => {
        const application = await tx.application.findUnique({ where: { id }, select: { type: true, status: true } });
        return application?.type === 'ssh' && application.status === 'active' && (await verifySshServerToken(tx, id, token));
      }));
    if (!ok) throw new ProblemError(401, 'unauthenticated', 'Server token not accepted');
  };

  app.get('/applications/:id/revoked-keys', limited, async (request, reply) => {
    await authenticate(request);
    const krl = await request.db((tx) => sshRevokedKeys(tx));
    reply.header('cache-control', 'no-store').type('application/octet-stream');
    return reply.send(krl);
  });

  app.get('/applications/:id/ca-keys', limited, async (request, reply) => {
    await authenticate(request);
    const keys = await request.db((tx) => listSshCaKeys(tx));
    reply.header('cache-control', 'no-store').type('text/plain; charset=utf-8');
    return keys.map((k) => `${k.publicKeyLine}\n`).join('');
  });
}
