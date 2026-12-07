import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  claimMappingRequest,
  claimMappingSetRequest,
  idParam,
  oidcClientRequest,
  samlConfigRequest,
  setupApplicationRequest,
  setupApplicationResponse,
  spMetadataImportRequest,
} from '@syntra/contracts';
import {
  ClaimMappingSetProtocolMismatchError,
  PERMISSIONS,
  isChangeClassHeld,
  standardClaims,
  REQUIRE_SIGNED_AUTHN_REQUESTS_BY_DEFAULT,
  applyClaimMappingSet,
  createClaimMapping,
  createClaimMappingSet,
  deleteClaimMapping,
  findClaimMapping,
  deleteClaimMappingSet,
  listClaimMappingSets,
  ensureActiveKey,
  fetchExternalDocument,
  findApplication,
  findSamlConfigByEntityId,
  findSamlConfigForApplication,
  listClaimMappings,
  listLogoutDeliveries,
  type MasterKeyProvider,
  recordEvent,
  type SamlConfigInput,
} from '@syntra/core';
import { invalidateProvider, parseSpMetadata } from '@syntra/protocols';
import {
  APPLICATION_SETUP_OPERATION,
  OIDC_CONFIGURE_OPERATION,
  SAML_CONFIGURE_OPERATION,
  applicationSetupProblem,
  applicationSetupRevision,
  applyApplicationSetup,
  applyOidcConfigure,
  applySamlConfigure,
  checkApplicationSetup,
  oidcConfigureRevision,
  samlConfigureRevision,
  type ApplicationSetupProposal,
  type ChangeActor,
  type SamlConfigureProposal,
} from '../../federation-changes.js';
import { ProblemError } from '../../plugins/problem-json.js';
import { heldReply, holdPrivilegedChange } from '../../privileged-changes.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';
import { tenantProtocolIdentity } from '../protocol-identity.js';

export interface AdminProtocolRouteOptions {
  /** From `OUTBOUND_ALLOW_PRIVATE`. See Task 2. */
  outboundAllowPrivate: boolean;
  /** Wraps the SAML signing key established when a configuration is written. */
  keyProvider: MasterKeyProvider;
  /** Where this deployment answers. Never the Host header. */
  publicUrl: string;
}

/** Exported for the OpenAPI description (`protocol-apps.openapi.ts`). */
export const claimParams = z.object({ id: z.string().uuid(), claimId: z.string().uuid() });
export const applyClaimSetRequest = z.object({ setId: z.string().uuid() });

export async function registerAdminProtocolRoutes(
  app: FastifyInstance,
  options: AdminProtocolRouteOptions,
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  const manage = { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) };
  const read = { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) };

  const provider = options.keyProvider;

  const actorOf = (request: FastifyRequest): ChangeActor => ({
    userId: request.session.userId,
    sourceIp: request.ip,
  });

  /**
   * SEPARATION OF DUTIES: where SSO and federation configuration is held, a
   * SAML write is validated and its signing key established now, and the
   * configuration is written when a second administrator approves.
   */
  const holdSamlConfigure = (request: FastifyRequest, applicationName: string, proposal: SamlConfigureProposal) =>
    request.db(async (tx) => {
      if (!(await isChangeClassHeld(tx, 'federation_config'))) return null;
      const { config } = proposal;
      return holdPrivilegedChange(request, tx, {
        changeClass: 'federation_config',
        operation: SAML_CONFIGURE_OPERATION,
        targetType: 'Application',
        targetId: proposal.applicationId,
        summary:
          `${proposal.importedFrom === undefined ? 'Change SAML settings of' : 'Import SAML metadata for'} "${applicationName}": ` +
          `entity ID ${config.spEntityId}, ACS ${config.acsUrls.join(', ') || 'none'}`,
        proposed: proposal as unknown as Record<string, unknown>,
        baseRevision: await samlConfigureRevision(tx, proposal),
      });
    });

  /**
   * Makes sure this tenant has a SAML signing key, before the transaction.
   *
   * Writing a `SamlConfig` is the moment a tenant commits to being an identity
   * provider, and `saveSamlConfig` exists in `packages/core` for exactly this
   * seam — the plan had this route call the bare `upsertSamlConfig`, which
   * would have put the key back where it was before commit 5b67bb9: created
   * only by whoever first fetched `/saml/metadata` on the tenant's own host,
   * so an administrator who configured a service provider and never did that
   * had every sign-in dead-end at 409 `saml-no-key` with nothing self-healing
   * it.
   *
   * Called with the transaction closed. RSA-2048 generation plus a self-signed
   * certificate is well over a second — a large bite out of the 5000 ms
   * `withTenant` budget spent on work that touches no row — and Global
   * Constraint 1 keeps that kind of work outside a transaction anyway. It is
   * idempotent, so every write after the first is a single read.
   */
  const ensureSamlKey = async (tenantId: string, primaryDomain: string | null) => {
    const identity = tenantProtocolIdentity({ primaryDomain }, options.publicUrl);
    await ensureActiveKey(tenantId, provider, 'saml', { commonName: identity.acsHost });
  };

  const requireApplication = async (
    request: FastifyRequest,
    id: string,
    type: 'saml' | 'oidc',
  ) => {
    const application = await request.db((tx) => findApplication(tx, id));
    if (!application) throw new ProblemError(404, 'not-found', 'No such application');
    if (application.type !== type) {
      throw new ProblemError(
        409,
        'wrong-application-type',
        `That application is not ${type === 'saml' ? 'a SAML' : 'an OIDC'} application`,
      );
    }
    return application;
  };

  /**
   * Refuses an entity ID another application in this tenant already holds.
   *
   * `(tenantId, spEntityId)` is unique in the database, which is what actually
   * guarantees `findSamlConfigByEntityId` resolves one row. This is the
   * readable half: without it the administrator gets whatever a unique
   * violation looks like from three layers down, and the thing they need to
   * know -- which application already has it -- is nowhere in it.
   */
  const refuseTakenEntityId = async (
    request: FastifyRequest,
    applicationId: string,
    spEntityId: string,
  ) => {
    const clash = await request.db((tx) => findSamlConfigByEntityId(tx, spEntityId));
    if (!clash || clash.applicationId === applicationId) return;
    const owner = await request.db((tx) => findApplication(tx, clash.applicationId));
    throw new ProblemError(
      409,
      'saml-entity-id-taken',
      'Entity ID already registered',
      `"${owner?.name ?? clash.applicationId}" already uses ${spEntityId}.`,
      {
        spEntityId,
        applicationId: clash.applicationId,
        application: owner?.name ?? null,
      },
    );
  };

  app.put('/applications/:id/saml', manage, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const body = samlConfigRequest.parse(request.body);

    const application = await requireApplication(request, id, 'saml');
    await refuseTakenEntityId(request, id, body.spEntityId);

    const tenant = await request.db((tx) =>
      tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }),
    );
    await ensureSamlKey(request.tenantId, tenant.primaryDomain);

    const proposal: SamlConfigureProposal = { applicationId: id, config: body };
    const held = await holdSamlConfigure(request, application.name, proposal);
    if (held) return heldReply(reply, held);

    return request.db((tx) => applySamlConfigure(tx, actorOf(request), proposal));
  });

  app.get('/applications/:id/saml', read, async (request) => {
    const { id } = idParam.parse(request.params);
    const record = await request.db((tx) => findSamlConfigForApplication(tx, id));
    if (!record) throw new ProblemError(404, 'not-found', 'Not configured');
    return record;
  });

  /**
   * The latest 50 logout deliveries to this application: OIDC back-channel
   * logout tokens, and SAML LogoutRequests sent over SOAP or carried by the
   * browser. Failed and skipped ones stay listed with the reason.
   */
  app.get('/applications/:id/logout-deliveries', read, async (request) => {
    const { id } = idParam.parse(request.params);
    const application = await request.db((tx) => findApplication(tx, id));
    if (!application) throw new ProblemError(404, 'not-found', 'No such application');
    return { deliveries: await request.db((tx) => listLogoutDeliveries(tx, id)) };
  });

  /**
   * "New application" in one step: the tile, its SAML or OpenID Connect
   * configuration and its claims, in one transaction.
   */
  app.post('/applications/setup', manage, async (request, reply) => {
    const body = setupApplicationRequest.parse(request.body);

    // Metadata first, outside any transaction: it may be a fetch.
    let parsed: ReturnType<typeof parseSpMetadata> | null = null;
    if (body.protocol === 'saml' && body.saml) {
      const xml =
        body.saml.metadataXml ??
        (body.saml.metadataUrl === undefined
          ? undefined
          : await fetchExternalDocument(body.saml.metadataUrl, {
              allowPrivateAddresses: options.outboundAllowPrivate,
            }).catch((cause: unknown) => {
              throw new ProblemError(400, 'metadata-fetch-failed', 'Metadata URL could not be read', undefined, {
                errors: [{ path: 'saml.metadataUrl', message: cause instanceof Error ? cause.message : 'Could not be read' }],
              });
            }));
      if (xml !== undefined) {
        try {
          parsed = parseSpMetadata(xml);
        } catch (cause) {
          throw new ProblemError(400, 'metadata-unreadable', 'Metadata could not be parsed', undefined, {
            errors: [{ path: 'saml.metadataXml', message: cause instanceof Error ? cause.message : 'Could not be parsed' }],
          });
        }
        if (body.saml.wantAuthnRequestsSigned && parsed.certificates.length === 0) {
          throw new ProblemError(409, 'metadata-has-no-signing-certificate', 'No signing certificate in metadata', undefined, {
            errors: [
              {
                path: 'saml.wantAuthnRequestsSigned',
                message: 'The metadata has no signing certificate. Turn off "Require signed requests" or use metadata that has one.',
              },
            ],
          });
        }
      }
    }

    const saml =
      body.protocol === 'saml' && body.saml
        ? {
            spEntityId: parsed?.entityId ?? body.saml.spEntityId!,
            acsUrls: parsed?.acsUrls ?? body.saml.acsUrls,
            defaultAcsUrl: parsed?.defaultAcsUrl ?? null,
            nameIdFormat: parsed?.nameIdFormats[0] ?? body.saml.nameIdFormat,
            spCertificates: parsed?.certificates ?? body.saml.spCertificates,
            encryptionCertificate: parsed?.encryptionCertificates[0] ?? null,
            sloUrl: parsed?.sloUrl ?? null,
            sloBinding: parsed?.sloBinding ?? 'HTTP-POST',
            sloSoapUrl: parsed?.sloSoapUrl ?? null,
            wantAuthnRequestsSigned: body.saml.wantAuthnRequestsSigned,
            claims: body.claims.kind === 'standard' ? standardClaims('saml') : [],
          }
        : undefined;
    const oidc =
      body.protocol === 'oidc' && body.oidc
        ? {
            redirectUris: body.oidc.redirectUris,
            scopes: body.oidc.scopes,
            claims: body.claims.kind === 'standard' ? standardClaims('oidc') : [],
          }
        : undefined;

    if (saml) {
      const tenant = await request.db((tx) =>
        tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }),
      );
      await ensureSamlKey(request.tenantId, tenant.primaryDomain);
    }

    const proposal: ApplicationSetupProposal = {
      definition: {
        name: body.name,
        slug: body.slug,
        description: body.description,
        category: body.category,
        launchUrl: body.launchUrl,
        saml,
        oidc,
      },
      protocol: body.protocol,
      claims: body.claims,
      source: parsed ? 'metadata' : 'manual',
    };

    // SEPARATION OF DUTIES: a new SAML or OpenID Connect application is
    // created on approval, and an OIDC client secret is handed to the
    // approver. A bookmark signs nobody in and is never held.
    if (saml || oidc) {
      const held = await request.db(async (tx) => {
        if (!(await isChangeClassHeld(tx, 'federation_config'))) return null;
        await checkApplicationSetup(tx, proposal);
        return holdPrivilegedChange(request, tx, {
          changeClass: 'federation_config',
          operation: APPLICATION_SETUP_OPERATION,
          targetType: 'Application',
          targetId: null,
          summary: saml
            ? `Create SAML application "${body.name}": entity ID ${saml.spEntityId}, ACS ${saml.acsUrls.join(', ') || 'none'}`
            : `Create OpenID Connect application "${body.name}": redirect URIs ${oidc!.redirectUris.join(', ') || 'none'}`,
          proposed: proposal as unknown as Record<string, unknown>,
          baseRevision: await applicationSetupRevision(tx, proposal),
        });
      });
      if (held) return heldReply(reply, held);
    }

    const created = await request
      .db((tx) => applyApplicationSetup(tx, actorOf(request), proposal))
      .catch(applicationSetupProblem);

    if (oidc) invalidateProvider(request.tenantId);

    // An OIDC client secret is in this response and in no other, ever.
    return reply.status(201).send(setupApplicationResponse.parse(created));
  });

  app.post('/applications/:id/saml/import', manage, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const body = spMetadataImportRequest.parse(request.body);

    const application = await requireApplication(request, id, 'saml');

    // A fetch, so it happens before any transaction opens, and it goes
    // through the outbound guard: the URL came from whoever is holding an
    // administrative session, and this endpoint hands the response back.
    // `fetchExternalDocument` checks every resolved address and then pins the
    // connection to the one it checked, so the name cannot answer differently
    // for the connection than it did for the check.
    const xml =
      'xml' in body
        ? body.xml
        : await fetchExternalDocument(body.url, {
            allowPrivateAddresses: options.outboundAllowPrivate,
          }).catch((cause: unknown) => {
            throw new ProblemError(
              502,
              'metadata-fetch-failed',
              'Metadata URL could not be read',
              cause instanceof Error ? cause.message : undefined,
            );
          });

    let parsed;
    try {
      parsed = parseSpMetadata(xml);
    } catch (cause) {
      throw new ProblemError(
        400,
        'metadata-unreadable',
        'Metadata could not be parsed',
        cause instanceof Error ? cause.message : undefined,
      );
    }

    // Read the row first. An import is a partial update — a metadata document
    // describes what the service provider *is*, and says nothing about the
    // decisions a tenant made about it — and `upsertSamlConfig` writes every
    // column. Without this read, re-importing metadata would silently turn
    // identity-provider-initiated sign-in back off, reset the assertion
    // lifetime, drop the NameID claim and undo a deliberate signing posture.
    const existing = await request.db((tx) => findSamlConfigForApplication(tx, id));

    const wantSigned =
      body.wantAuthnRequestsSigned ??
      existing?.wantAuthnRequestsSigned ??
      REQUIRE_SIGNED_AUTHN_REQUESTS_BY_DEFAULT;

    if (wantSigned && parsed.certificates.length === 0) {
      // Ruling A2-10, at the one place the fix is actionable. The alternative
      // — writing `false` because the document happened to carry no signing
      // certificate — is a tenant inheriting a weaker posture from a file
      // somebody was talked into uploading, which is what that ruling exists
      // to prevent.
      throw new ProblemError(
        409,
        'metadata-has-no-signing-certificate',
        'No signing certificate in metadata',
        'This application requires signed requests. If the service provider does not sign them, import with wantAuthnRequestsSigned: false.',
      );
    }

    const input: SamlConfigInput = {
      spEntityId: parsed.entityId,
      acsUrls: parsed.acsUrls,
      defaultAcsUrl: parsed.defaultAcsUrl,
      acsBinding: existing?.acsBinding ?? 'HTTP-POST',
      nameIdFormat:
        parsed.nameIdFormats[0] ??
        existing?.nameIdFormat ??
        'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      nameIdClaim: existing?.nameIdClaim ?? null,
      spCertificates: parsed.certificates,
      wantAuthnRequestsSigned: wantSigned,
      // The SP's own encryption certificate is published in the same
      // document, so an import may start encrypting for a tenant that asked
      // for it — but it never starts encrypting for one that did not.
      encryptAssertions: existing?.encryptAssertions ?? false,
      // How the IdP signs is not in SP metadata; an import keeps the choice.
      signResponse: existing?.signResponse ?? false,
      encryptionCertificate:
        parsed.encryptionCertificates[0] ?? existing?.encryptionCertificate ?? null,
      sloUrl: parsed.sloUrl,
      // The binding comes with the URL it was published for. Keeping the old
      // binding against a newly imported URL is how an SP that only serves
      // HTTP-Redirect ended up being POSTed its LogoutResponse.
      sloBinding: parsed.sloBinding ?? existing?.sloBinding ?? 'HTTP-POST',
      // The SOAP endpoint is the SP's own fact, like the URL above; whether
      // logouts are sent on to it is the tenant's choice and is kept.
      sloSoapUrl: parsed.sloSoapUrl,
      allowIdpInitiated: existing?.allowIdpInitiated ?? false,
      wsFedEnabled: existing?.wsFedEnabled ?? false,
      assertionLifetimeMs: existing?.assertionLifetimeMs ?? 300_000,
    };

    if (input.encryptAssertions && input.encryptionCertificate === null) {
      throw new ProblemError(
        409,
        'metadata-has-no-encryption-certificate',
        'No encryption certificate in metadata',
        'This application encrypts assertions and needs one.',
      );
    }

    await refuseTakenEntityId(request, id, input.spEntityId);

    const tenant = await request.db((tx) =>
      tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }),
    );
    await ensureSamlKey(request.tenantId, tenant.primaryDomain);

    const proposal: SamlConfigureProposal = {
      applicationId: id,
      config: input,
      importedFrom: 'xml' in body ? 'upload' : body.url,
    };
    const held = await holdSamlConfigure(request, application.name, proposal);
    if (held) return heldReply(reply, held);

    return request.db((tx) => applySamlConfigure(tx, actorOf(request), proposal));
  });

  app.put('/applications/:id/oidc', manage, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const body = oidcClientRequest.parse(request.body);

    const application = await requireApplication(request, id, 'oidc');
    const proposal = { applicationId: id, config: body };

    // SEPARATION OF DUTIES: the client is written on approval, and a new or
    // rotated client secret is handed to the approver.
    const held = await request.db(async (tx) => {
      if (!(await isChangeClassHeld(tx, 'federation_config'))) return null;
      return holdPrivilegedChange(request, tx, {
        changeClass: 'federation_config',
        operation: OIDC_CONFIGURE_OPERATION,
        targetType: 'Application',
        targetId: id,
        summary:
          `Change OpenID Connect settings of "${application.name}": client ${body.clientId}, ` +
          `redirect URIs ${body.redirectUris.join(', ') || 'none'}${body.rotateSecret ? ', with a new client secret' : ''}`,
        proposed: proposal,
        baseRevision: await oidcConfigureRevision(tx, proposal),
      });
    });
    if (held) return heldReply(reply, held);

    const result = await request.db((tx) => applyOidcConfigure(tx, actorOf(request), proposal));

    // The Provider loaded this tenant's clients once, at construction. The
    // write above already bumped `oidcConfigGeneration` (a trigger on
    // `OidcClient`), which is what every OTHER replica rebuilds on; this only
    // saves this one the comparison.
    invalidateProvider(request.tenantId);

    // The secret is in this response and in no other, ever.
    return { ...result.record, clientSecret: result.clientSecret };
  });

  app.get('/applications/:id/oidc', read, async (request) => {
    const { id } = idParam.parse(request.params);
    const row = await request.db((tx) =>
      tx.oidcClient.findUnique({ where: { applicationId: id } }),
    );
    if (!row) throw new ProblemError(404, 'not-found', 'Not configured');
    // The hash never leaves the server either. It is not a secret, but it is
    // one offline guess away from being one for a client that chose its own.
    const { clientSecretHash: _hidden, ...rest } = row;
    return rest;
  });

  /**
   * Reusable claim mapping sets.
   *
   * A tenant-level template rather than something hanging off an application:
   * the whole point is that many applications receive the same four claims,
   * and a set owned by one of them would be a set the others could not see.
   */
  app.get('/claim-sets', read, async (request) => ({
    sets: await request.db((tx) => listClaimMappingSets(tx)),
  }));

  app.post('/claim-sets', manage, async (request, reply) => {
    const body = claimMappingSetRequest.parse(request.body);
    const created = await request.db((tx) => createClaimMappingSet(tx, body as never));
    return reply.status(201).send(created);
  });

  app.delete('/claim-sets/:id', manage, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    // The applications keep what was stamped onto them. Deleting a template is
    // not a decision about the integrations built from it.
    await request.db((tx) => deleteClaimMappingSet(tx, id));
    return reply.status(204).send();
  });

  /**
   * Stamps a set onto one application.
   *
   * Answers with what it ADDED and what was already there. "Applied" with no
   * numbers is indistinguishable from "did nothing", and doing nothing is the
   * ordinary outcome of applying a set twice.
   */
  app.post('/applications/:id/claims/apply-set', manage, async (request) => {
    const { id } = idParam.parse(request.params);
    const { setId } = applyClaimSetRequest.parse(request.body);

    return request
      .db((tx) => applyClaimMappingSet(tx, id, setId))
      .catch((cause: unknown) => {
        if (cause instanceof ClaimMappingSetProtocolMismatchError) {
          // 409, and the message names both protocols. A SAML set on an OIDC
          // application would write rows that protocol's builder never reads.
          throw new ProblemError(
            409,
            'protocol-mismatch',
            'That set is for a different protocol',
            cause.message,
          );
        }
        throw cause;
      });
  });

  app.get('/applications/:id/claims', read, async (request) => {
    const { id } = idParam.parse(request.params);
    return request.db(async (tx) => ({
      saml: await listClaimMappings(tx, id, 'saml'),
      oidc: await listClaimMappings(tx, id, 'oidc'),
    }));
  });

  /** One mapping of this application; 404 for another application's, or one removed. */
  app.get('/applications/:id/claims/:claimId', read, async (request) => {
    const { id, claimId } = claimParams.parse(request.params);
    const mapping = await request.db((tx) => findClaimMapping(tx, id, claimId));
    if (!mapping) throw new ProblemError(404, 'not-found', 'Claim mapping not found');
    return mapping;
  });

  app.post('/applications/:id/claims', manage, async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const body = claimMappingRequest.parse(request.body);

    const application = await request.db((tx) => findApplication(tx, id));
    if (!application) throw new ProblemError(404, 'not-found', 'No such application');

    // `(applicationId, protocol, claimName)` is unique in the database; this
    // is the readable half, naming the claim and the application.
    const taken = await request.db((tx) =>
      tx.claimMapping.findFirst({
        where: { applicationId: id, protocol: body.protocol, claimName: body.claimName },
        select: { id: true },
      }),
    );
    if (taken) {
      const message = `Claim "${body.claimName}" (${body.protocol}) is already mapped on "${application.name}".`;
      throw new ProblemError(409, 'claim-taken', 'Claim already mapped', message, {
        errors: [{ path: 'claimName', message }],
        claimMappingId: taken.id,
      });
    }

    const created = await request.db(async (tx) => {
      const mapping = await createClaimMapping(tx, id, body);
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.claim_mapping_changed',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: {
          change: 'added',
          protocol: body.protocol,
          claimName: body.claimName,
          sourceKind: body.sourceKind,
        },
      });
      return mapping;
    });
    return reply.status(201).send(created);
  });

  app.delete('/applications/:id/claims/:claimId', manage, async (request, reply) => {
    const { id, claimId } = claimParams.parse(request.params);

    await request.db(async (tx) => {
      // Scoped by the application in the path, and only an event when a row
      // went: a claim of a different application than :id is not removed.
      if ((await deleteClaimMapping(tx, id, claimId)) === 0) return;
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.claim_mapping_changed',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { change: 'removed', claimMappingId: claimId },
      });
    });
    return reply.status(204).send();
  });
}
