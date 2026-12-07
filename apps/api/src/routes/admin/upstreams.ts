import type { FastifyInstance } from 'fastify';
import {
  idParam,
  upstreamDeleteQuery,
  upstreamGroupMappingsRequest,
  upstreamIdpRequest,
  type UpstreamTestResponse,
} from '@syntra/contracts';
import {
  PERMISSIONS,
  UpstreamDeleteError,
  certificateFacts,
  deleteUpstream,
  getUpstreamDetail,
  listUpstreamGroupMappings,
  listUpstreams,
  type MasterKeyProvider,
  recordEvent,
  heldSecretName,
  isChangeClassHeld,
  putSecret,
  upstreamClientSecret,
  verifiedEmailDomains,
  type UpstreamIdpDetail,
} from '@syntra/core';
import { upstreamDiscoveryFacts, upstreamOidcConfig } from '@syntra/protocols';
import {
  UPSTREAM_CONFIGURE_OPERATION,
  UPSTREAM_GROUP_MAPPINGS_OPERATION,
  applyUpstreamConfigure,
  applyUpstreamGroupMappings,
  checkGroupMappings,
  upstreamConfigureRevision,
  upstreamGroupMappingsRevision,
} from '../../federation-changes.js';
import { ProblemError } from '../../plugins/problem-json.js';
import { heldReply, holdPrivilegedChange } from '../../privileged-changes.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';
import { tenantProtocolIdentity } from '../protocol-identity.js';

export interface AdminUpstreamRouteOptions {
  /** Wraps the upstream client secret on its way into the vault. */
  keyProvider: MasterKeyProvider;
  /** From `OUTBOUND_ALLOW_PRIVATE`, for the discovery a test performs. */
  outboundAllowPrivate: boolean;
  /** `PUBLIC_URL`, for the addresses the provider is given (`serviceProvider`). */
  publicUrl: string;
}

type Check = UpstreamTestResponse['checks'][number];

/**
 * Checks a saved provider without signing anybody in.
 *
 * OIDC: reads the discovery document through the outbound guard, the same
 * fetch a sign-in makes. SAML: reads the certificates on file; nothing is
 * fetched. Neither proves the client secret or a signature is accepted --
 * only a sign-in does.
 */
async function testUpstream(
  upstream: UpstreamIdpDetail,
  secret: string | null,
  outboundAllowPrivate: boolean,
  now: Date,
): Promise<UpstreamTestResponse> {
  const checks: Check[] = [];
  let discovered: UpstreamTestResponse['discovered'] = null;
  const certificates: UpstreamTestResponse['certificates'] = [];

  if (upstream.protocol === 'oidc') {
    try {
      const config = await upstreamOidcConfig(
        { issuerUrl: upstream.issuerUrl ?? '', clientId: upstream.clientId ?? '' },
        secret,
        { allowPrivateAddresses: outboundAllowPrivate },
      );
      const facts = upstreamDiscoveryFacts(config);
      discovered = {
        issuer: facts.issuer,
        authorizationEndpoint: facts.authorizationEndpoint,
        tokenEndpoint: facts.tokenEndpoint,
        userinfoEndpoint: facts.userinfoEndpoint,
        jwksUri: facts.jwksUri,
      };
      checks.push({ check: 'discovery', status: 'ok', message: null });
      checks.push({
        check: 'endpoints',
        status: facts.authorizationEndpoint && facts.tokenEndpoint ? 'ok' : 'failed',
        message: null,
      });
      checks.push({
        check: 'signing_keys',
        status: facts.jwksUri ? 'ok' : 'failed',
        message: null,
      });
      // An `id_token` signed with a shared secret has no published key to
      // verify against and is refused at sign-in.
      const algorithms = facts.idTokenSigningAlgorithms;
      if (algorithms.length > 0) {
        checks.push({
          check: 'signing_algorithm',
          status: algorithms.some((alg) => !alg.startsWith('HS') && alg !== 'none')
            ? 'ok'
            : 'failed',
          message: algorithms.join(', '),
        });
      }
    } catch (cause) {
      checks.push({
        check: 'discovery',
        status: 'failed',
        message: cause instanceof Error ? cause.message : null,
      });
    }
    checks.push({
      check: 'client_secret',
      status: upstream.hasClientSecret ? 'ok' : 'warning',
      message: null,
    });
  } else {
    checks.push({ check: 'sso_url', status: upstream.ssoUrl ? 'ok' : 'failed', message: null });
    for (const pem of upstream.idpCertificates) {
      const facts = certificateFacts(pem);
      certificates.push({
        subject: facts.subject,
        notAfter: facts.notAfter ? facts.notAfter.toISOString() : null,
        expired: facts.notAfter !== null && facts.notAfter.getTime() <= now.getTime(),
      });
    }
    // None on file with signatures required is a provider no assertion can
    // be checked against. An expired or unreadable one is a warning: the
    // signature check reads the key, not the dates.
    const doubtful = certificates.some((c) => c.notAfter === null || c.expired);
    checks.push({
      check: 'certificates',
      status:
        certificates.length === 0
          ? upstream.wantAssertionsSigned
            ? 'failed'
            : 'warning'
          : doubtful
            ? 'warning'
            : 'ok',
      message: null,
    });
  }

  return { ok: checks.every((c) => c.status !== 'failed'), checks, discovered, certificates };
}

/**
 * The upstream identity providers this tenant may delegate authentication to.
 *
 * Two properties this file exists to hold:
 *
 * - **The client secret goes in and never comes out.** It is written to the
 *   vault under a name the row points at, and `UpstreamIdpRecord` does not
 *   carry `clientSecretName` at all — not the secret, and not the handle that
 *   would tell an attacker with a vault read where to look. Spec section 12
 *   says a secret is replaced rather than read back, and the only way to hold
 *   to that is for no response shape to be able to express it.
 * - **A write is a whole record.** `upsertUpstream` sets every column, which
 *   is why the request schema carries a default for each one: a body that left
 *   `wantAssertionsSigned` out would otherwise reset it, and the field that
 *   silently resets is always the one that mattered. Omitting `clientSecret`
 *   is the single exception, and it leaves the stored one alone.
 */
export async function registerAdminUpstreamRoutes(
  app: FastifyInstance,
  options: AdminUpstreamRouteOptions,
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  const provider = options.keyProvider;

  app.get(
    '/upstreams',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request) => ({ upstreams: await request.db((tx) => listUpstreams(tx)) }),
  );

  /**
   * One provider, enabled or not, with what a console needs beside it: whether
   * a secret is stored (never the secret), how many accounts and memberships
   * hang off it, which routing rules send sign-ins to it, and the tenant's
   * verified email domains -- the only ones just-in-time accounts are made in
   * -- and the addresses to give the provider.
   */
  app.get(
    '/upstreams/:id',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request.db(async (tx) => {
        const detail = await getUpstreamDetail(tx, id);
        if (!detail) throw new ProblemError(404, 'not-found', 'Identity provider not found');
        const tenant = await tx.tenant.findUniqueOrThrow({
          where: { id: request.tenantId },
          select: { primaryDomain: true },
        });
        // The same derivation `federation.ts` checks against, so what the
        // administrator copies into the provider is what a sign-in expects.
        const base = tenantProtocolIdentity(tenant, options.publicUrl).base;
        return {
          ...detail,
          verifiedEmailDomains: await verifiedEmailDomains(tx),
          serviceProvider:
            detail.protocol === 'oidc'
              ? { redirectUri: `${base}/federation/oidc/callback` }
              : {
                  entityId: `${base}/federation/saml/metadata`,
                  acsUrl: `${base}/federation/saml/acs`,
                  metadataUrl: `${base}/federation/saml/metadata?upstream=${encodeURIComponent(detail.slug)}`,
                },
        };
      });
    },
  );

  app.post(
    '/upstreams/:id/test',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const detail = await request.db((tx) => getUpstreamDetail(tx, id));
      if (!detail) throw new ProblemError(404, 'not-found', 'Identity provider not found');
      // A vault read and a network fetch, both outside every transaction.
      const secret =
        detail.protocol === 'oidc'
          ? await upstreamClientSecret(request.tenantId, provider, id)
          : null;
      const result = await testUpstream(detail, secret, options.outboundAllowPrivate, new Date());
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'access.upstream_tested',
          targetType: 'UpstreamIdp',
          targetId: id,
          outcome: result.ok ? 'success' : 'failure',
          sourceIp: request.ip,
          payload: {
            slug: detail.slug,
            failed: result.checks.filter((c) => c.status === 'failed').map((c) => c.check),
          },
        }),
      );
      return result;
    },
  );

  app.delete(
    '/upstreams/:id',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const ack = upstreamDeleteQuery.parse(request.query);
      try {
        const deleted = await request.db((tx) =>
          deleteUpstream(
            tx,
            id,
            { links: ack.ackLinks, memberships: ack.ackMemberships },
            { userId: request.session.userId, sourceIp: request.ip },
          ),
        );
        if (!deleted) throw new ProblemError(404, 'not-found', 'Identity provider not found');
      } catch (cause) {
        if (cause instanceof UpstreamDeleteError) {
          throw new ProblemError(
            409,
            cause.code === 'routing-rules' ? 'upstream-in-use' : 'upstream-counts-changed',
            cause.code === 'routing-rules' ? 'Used by a sign-in rule' : 'Counts changed',
            cause.message,
          );
        }
        throw cause;
      }
      return reply.status(204).send();
    },
  );

  app.get(
    '/upstreams/:id/group-mappings',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request.db(async (tx) => {
        const detail = await getUpstreamDetail(tx, id);
        if (!detail) throw new ProblemError(404, 'not-found', 'Identity provider not found');
        return { mappings: await listUpstreamGroupMappings(tx, id) };
      });
    },
  );

  /**
   * The whole set, replaced. A group no longer mapped loses the memberships
   * this provider gave, in the same transaction.
   */
  app.put(
    '/upstreams/:id/group-mappings',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = upstreamGroupMappingsRequest.parse(request.body);
      const proposal = { upstreamId: id, mappings: body.mappings };

      const held = await request.db(async (tx) => {
        const detail = await getUpstreamDetail(tx, id);
        if (!detail) throw new ProblemError(404, 'not-found', 'Identity provider not found');
        if (!(await isChangeClassHeld(tx, 'federation_config'))) return null;
        await checkGroupMappings(tx, body.mappings);
        return holdPrivilegedChange(request, tx, {
          changeClass: 'federation_config',
          operation: UPSTREAM_GROUP_MAPPINGS_OPERATION,
          targetType: 'UpstreamIdp',
          targetId: id,
          summary: `Change group mappings of identity provider "${detail.name}": ${body.mappings.length} mapped`,
          proposed: proposal,
          baseRevision: await upstreamGroupMappingsRevision(tx, proposal),
        });
      });
      if (held) return heldReply(reply, held);

      return request.db((tx) =>
        applyUpstreamGroupMappings(tx, { userId: request.session.userId, sourceIp: request.ip }, proposal),
      );
    },
  );

  app.post(
    '/upstreams',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const body = upstreamIdpRequest.parse(request.body);

      // SEPARATION OF DUTIES: where SSO and federation configuration is held,
      // the provider is written on approval. Its client secret never goes on
      // the request: it is sealed in the vault under the request's own name,
      // read by the handler, and deleted when the request closes.
      const held = await request.db(async (tx) => {
        if (!(await isChangeClassHeld(tx, 'federation_config'))) return null;
        const { clientSecret, ...upstream } = body;
        const proposal = { upstream, secretHeld: clientSecret !== undefined };
        const existing = await tx.upstreamIdp.findFirst({ where: { slug: body.slug }, select: { id: true } });
        const row = await holdPrivilegedChange(request, tx, {
          changeClass: 'federation_config',
          operation: UPSTREAM_CONFIGURE_OPERATION,
          targetType: 'UpstreamIdp',
          targetId: existing?.id ?? null,
          summary: `${existing ? 'Change' : 'Create'} identity provider "${body.name}" (${body.protocol === 'saml' ? 'SAML' : 'OIDC'})${clientSecret !== undefined ? ', with a new client secret' : ''}`,
          proposed: proposal,
          baseRevision: await upstreamConfigureRevision(tx, proposal),
        });
        if (clientSecret !== undefined) await putSecret(tx, provider, heldSecretName(row.id), clientSecret);
        return row;
      });
      if (held) return heldReply(reply, held);

      const record = await request.db((tx) =>
        applyUpstreamConfigure(tx, provider, { userId: request.session.userId, sourceIp: request.ip }, body),
      );

      return reply.status(201).send(record);
    },
  );
}
