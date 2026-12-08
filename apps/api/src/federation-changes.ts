import type { z } from 'zod';
import type { TenantClient } from '@syntra/db';
import type { setupApplicationRequest } from '@syntra/contracts';
import {
  ClaimMappingSetProtocolMismatchError,
  EntityIdTakenError,
  SlugTakenError,
  UpstreamGroupMappingError,
  applyClaimMappingSet,
  createApplicationFromDefinition,
  findApplication,
  findSamlConfigByEntityId,
  findSamlConfigForApplication,
  getSecret,
  getUpstreamDetail,
  heldSecretName,
  listUpstreamGroupMappings,
  recordConnectorCredentialChanged,
  recordEvent,
  replaceUpstreamGroupMappings,
  revisionOf,
  upsertOidcClient,
  upsertSamlConfig,
  upsertUpstream,
  type ApplicationDefinition,
  type CreatedFromCatalog,
  type MasterKeyProvider,
  type PrivilegedChangeHandler,
  type PrivilegedChangeHandlers,
  type ReplaceGroupMappingsResult,
  type SamlConfigInput,
  type SamlConfigRecord,
  type UpstreamIdpRecord,
  type UpstreamInput,
} from '@syntra/core';
import { ProblemError } from './plugins/problem-json.js';

/**
 * The `federation_config` change class: who this tenant trusts to sign people
 * in, and which applications it signs people in to.
 *
 * Each write is one function here, called by its route when the class is not
 * held and by its handler when a second administrator approves, so a held
 * change is applied and audited by the code the direct route runs.
 *
 * Held: creating an application with SAML or OpenID Connect, an application's
 * SAML or OpenID Connect settings (typed or imported from metadata), and an
 * upstream identity provider or its group mappings. Not held: claim mappings,
 * bookmarks, and deleting a provider.
 */

export const SAML_CONFIGURE_OPERATION = 'access.saml_configure';
export const OIDC_CONFIGURE_OPERATION = 'access.oidc_configure';
export const APPLICATION_SETUP_OPERATION = 'access.application_setup';
export const UPSTREAM_CONFIGURE_OPERATION = 'access.upstream_configure';
export const UPSTREAM_GROUP_MAPPINGS_OPERATION = 'access.upstream_group_mappings';

/** Operations after which this replica's OIDC provider is rebuilt. */
export const OIDC_CLIENT_OPERATIONS: ReadonlySet<string> = new Set([
  OIDC_CONFIGURE_OPERATION,
  APPLICATION_SETUP_OPERATION,
]);

/** Who makes the write effective: the caller, or the approver of a held change. */
export interface ChangeActor {
  userId: string;
  sourceIp: string | null;
  changeRequestId?: string;
}

const link = (actor: ChangeActor) =>
  actor.changeRequestId ? { changeRequestId: actor.changeRequestId } : {};

/** A database row as JSON, so dates hash as strings. */
const plain = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value ?? null, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
  );

// ---- SAML settings of an application -----------------------------------------

export interface SamlConfigureProposal {
  applicationId: string;
  config: SamlConfigInput;
  /** Set for a metadata import: `upload`, or the URL the metadata was read from. */
  importedFrom?: string;
}

export async function samlConfigureRevision(
  tx: TenantClient,
  proposed: SamlConfigureProposal,
): Promise<string> {
  const application = await findApplication(tx, proposed.applicationId);
  return revisionOf(
    plain({
      application: application ? { id: application.id, type: application.type } : null,
      config: await findSamlConfigForApplication(tx, proposed.applicationId),
    }),
  );
}

export async function applySamlConfigure(
  tx: TenantClient,
  actor: ChangeActor,
  proposed: SamlConfigureProposal,
): Promise<SamlConfigRecord> {
  const { applicationId, config } = proposed;
  const saved = await upsertSamlConfig(tx, applicationId, config);
  await recordEvent(tx, {
    actorUserId: actor.userId,
    action: proposed.importedFrom === undefined ? 'access.saml_configured' : 'access.saml_metadata_imported',
    targetType: 'Application',
    targetId: applicationId,
    outcome: 'success',
    sourceIp: actor.sourceIp,
    // The allowlist is the security-relevant field, so it goes in the log: a
    // widened ACS list is the change a reviewer needs to see, and so is a
    // service provider that stopped having to sign its requests.
    payload:
      proposed.importedFrom === undefined
        ? {
            spEntityId: config.spEntityId,
            acsUrls: config.acsUrls,
            wantAuthnRequestsSigned: config.wantAuthnRequestsSigned,
            allowIdpInitiated: config.allowIdpInitiated,
            wsFedEnabled: config.wsFedEnabled,
            sloUrl: config.sloUrl,
            sloSoapUrl: saved.sloSoapUrl,
            sloPropagate: saved.sloPropagate,
            ...link(actor),
          }
        : {
            spEntityId: config.spEntityId,
            acsUrls: config.acsUrls,
            source: proposed.importedFrom,
            wantAuthnRequestsSigned: config.wantAuthnRequestsSigned,
            ...link(actor),
          },
  });
  return saved;
}

// ---- OpenID Connect settings of an application -------------------------------

export interface OidcConfigureProposal {
  applicationId: string;
  config: Parameters<typeof upsertOidcClient>[2];
}

export async function oidcConfigureRevision(
  tx: TenantClient,
  proposed: OidcConfigureProposal,
): Promise<string> {
  const application = await findApplication(tx, proposed.applicationId);
  return revisionOf(
    plain({
      application: application ? { id: application.id, type: application.type } : null,
      client: await tx.oidcClient.findUnique({ where: { applicationId: proposed.applicationId } }),
    }),
  );
}

export async function applyOidcConfigure(
  tx: TenantClient,
  actor: ChangeActor,
  proposed: OidcConfigureProposal,
): Promise<Awaited<ReturnType<typeof upsertOidcClient>>> {
  const { applicationId, config } = proposed;
  const saved = await upsertOidcClient(tx, applicationId, config);
  await recordEvent(tx, {
    actorUserId: actor.userId,
    action: 'access.oidc_configured',
    targetType: 'Application',
    targetId: applicationId,
    outcome: 'success',
    sourceIp: actor.sourceIp,
    payload: {
      clientId: config.clientId,
      redirectUris: config.redirectUris,
      secretRotated: saved.clientSecret !== null,
      // The one grant with no `authorize()` decision behind it. Turning it on
      // is the line in this log a reviewer is looking for.
      clientCredentialsEnabled: config.clientCredentialsEnabled,
      deviceGrantEnabled: config.deviceGrantEnabled,
      scopes: config.scopes,
      ...link(actor),
    },
  });
  return saved;
}

/** The application a SAML or OIDC write is for, or the refusal the route gives. */
async function requireApplicationOfType(tx: TenantClient, id: string, type: 'saml' | 'oidc') {
  const application = await findApplication(tx, id);
  if (!application) throw new ProblemError(404, 'not-found', 'No such application');
  if (application.type !== type) {
    throw new ProblemError(
      409,
      'wrong-application-type',
      `That application is not ${type === 'saml' ? 'a SAML' : 'an OIDC'} application`,
    );
  }
  return application;
}

// ---- A new application with its sign-in configuration ------------------------

export interface ApplicationSetupProposal {
  definition: ApplicationDefinition;
  protocol: 'saml' | 'oidc' | 'bookmark';
  claims: z.infer<typeof setupApplicationRequest>['claims'];
  source: 'metadata' | 'manual';
}

export async function applicationSetupRevision(
  tx: TenantClient,
  proposed: ApplicationSetupProposal,
): Promise<string> {
  const { slug, saml } = proposed.definition;
  const slugClash = slug
    ? await tx.application.findFirst({ where: { slug }, select: { id: true } })
    : null;
  const entityClash = saml ? await findSamlConfigByEntityId(tx, saml.spEntityId) : null;
  return revisionOf({
    create: slug ?? proposed.definition.name,
    slugClash: slugClash?.id ?? null,
    entityClash: entityClash?.applicationId ?? null,
  });
}

/** The refusals of `applyApplicationSetup`, as the route answers them. */
export function applicationSetupProblem(cause: unknown): never {
  if (cause instanceof SlugTakenError) {
    throw new ProblemError(409, 'slug-taken', 'Slug already in use', undefined, {
      errors: [{ path: 'slug', message: cause.message }],
    });
  }
  if (cause instanceof EntityIdTakenError) {
    throw new ProblemError(409, 'entity-id-taken', 'Already registered', cause.message);
  }
  if (cause instanceof ClaimMappingSetProtocolMismatchError) {
    throw new ProblemError(409, 'claim-set-protocol-mismatch', 'Claim set is for another protocol', cause.message);
  }
  throw cause;
}

/** Refuses a claim set that does not exist. Read under RLS: another tenant's is unknown. */
export async function requireClaimSet(tx: TenantClient, proposed: ApplicationSetupProposal): Promise<void> {
  if (proposed.claims.kind !== 'set' || proposed.protocol === 'bookmark') return;
  const set = await tx.claimMappingSet.findUnique({ where: { id: proposed.claims.setId } });
  if (!set) {
    throw new ProblemError(404, 'not-found', 'No such claim set', undefined, {
      errors: [{ path: 'claims', message: 'That claim set does not exist.' }],
    });
  }
}

/**
 * What `applyApplicationSetup` refuses, checked without writing, so the
 * requester of a held change hears about a taken slug or entity ID at once.
 */
export async function checkApplicationSetup(tx: TenantClient, proposed: ApplicationSetupProposal): Promise<void> {
  await requireClaimSet(tx, proposed);
  const { slug, saml } = proposed.definition;
  if (slug && (await tx.application.findFirst({ where: { slug }, select: { id: true } }))) {
    applicationSetupProblem(new SlugTakenError(slug));
  }
  const clash = saml ? await findSamlConfigByEntityId(tx, saml.spEntityId) : null;
  if (saml && clash) {
    const owner = await findApplication(tx, clash.applicationId);
    applicationSetupProblem(new EntityIdTakenError(saml.spEntityId, owner?.name ?? clash.applicationId));
  }
}

export async function applyApplicationSetup(
  tx: TenantClient,
  actor: ChangeActor,
  proposed: ApplicationSetupProposal,
): Promise<CreatedFromCatalog> {
  await requireClaimSet(tx, proposed);
  const result = await createApplicationFromDefinition(tx, proposed.definition);
  if (proposed.claims.kind === 'set' && proposed.protocol !== 'bookmark') {
    await applyClaimMappingSet(tx, result.applicationId, proposed.claims.setId);
  }
  await recordEvent(tx, {
    actorUserId: actor.userId,
    action: 'access.application_created',
    targetType: 'Application',
    targetId: result.applicationId,
    outcome: 'success',
    sourceIp: actor.sourceIp,
    payload: {
      slug: result.slug,
      protocol: result.protocol,
      source: proposed.source,
      claims: proposed.claims.kind,
      ...link(actor),
    },
  });
  return result;
}

// ---- Upstream identity providers ---------------------------------------------

export interface UpstreamConfigureProposal {
  /** Every setting but the client secret, which is never stored on a request. */
  upstream: Omit<UpstreamInput, 'clientSecret'>;
  /** A client secret came with the change and is sealed under `heldSecretName`. */
  secretHeld: boolean;
}

export async function upstreamConfigureRevision(
  tx: TenantClient,
  proposed: UpstreamConfigureProposal,
): Promise<string> {
  const row = await tx.upstreamIdp.findFirst({ where: { slug: proposed.upstream.slug } });
  return revisionOf(plain({ slug: proposed.upstream.slug, row }));
}

export async function applyUpstreamConfigure(
  tx: TenantClient,
  provider: MasterKeyProvider,
  actor: ChangeActor,
  input: UpstreamInput,
): Promise<UpstreamIdpRecord> {
  const saved = await upsertUpstream(tx, provider, input);
  await recordEvent(tx, {
    actorUserId: actor.userId,
    action: 'access.upstream_configured',
    targetType: 'UpstreamIdp',
    targetId: saved.id,
    outcome: 'success',
    sourceIp: actor.sourceIp,
    // Never the secret, and never its vault name. What a reviewer needs is
    // which provider this tenant now trusts to authenticate people, and
    // whether it is on.
    payload: {
      slug: saved.slug,
      protocol: saved.protocol,
      enabled: saved.enabled,
      issuerUrl: saved.issuerUrl,
      idpEntityId: saved.idpEntityId,
      ssoUrl: saved.ssoUrl,
      createUsers: saved.createUsers,
      // On the audit event, always, and not only when it is on. "Who let this
      // upstream take over existing accounts, and when" is the question a
      // reviewer asks after the fact, and an event that records the setting
      // only in its dangerous state cannot answer when it was turned back off.
      allowLoginAdoption: saved.allowLoginAdoption,
      secretWritten: input.clientSecret !== undefined,
      ...link(actor),
    },
  });
  if (input.clientSecret !== undefined) {
    await recordConnectorCredentialChanged(tx, actor.userId, 'UpstreamIdp', saved.id, actor.sourceIp);
  }
  return saved;
}

export interface UpstreamGroupMappingsProposal {
  upstreamId: string;
  mappings: { value: string; groupId: string }[];
}

export async function upstreamGroupMappingsRevision(
  tx: TenantClient,
  proposed: UpstreamGroupMappingsProposal,
): Promise<string> {
  const upstream = await tx.upstreamIdp.findFirst({ where: { id: proposed.upstreamId }, select: { id: true } });
  const mappings = (await listUpstreamGroupMappings(tx, proposed.upstreamId))
    .map((mapping) => `${mapping.groupId}\u0000${mapping.value}`)
    .sort();
  return revisionOf({ upstream: upstream?.id ?? null, mappings });
}

/** The refusals of a group mapping write, as the route answers them. */
export function groupMappingProblem(cause: unknown): never {
  if (cause instanceof UpstreamGroupMappingError) {
    throw new ProblemError(
      cause.code === 'unknown-group' ? 404 : 409,
      cause.code === 'unknown-group' ? 'not-found' : 'group-source-owned',
      cause.code === 'unknown-group' ? 'Group not found' : 'Group is synced from a source',
      cause.message,
      { errors: [{ path: `mappings.${cause.index}.groupId`, message: cause.message }] },
    );
  }
  throw cause;
}

/**
 * What `replaceUpstreamGroupMappings` refuses, checked without writing, so
 * the requester of a held change hears about an unusable group at once.
 */
export async function checkGroupMappings(
  tx: TenantClient,
  mappings: UpstreamGroupMappingsProposal['mappings'],
): Promise<void> {
  const groups = await tx.group.findMany({
    where: { id: { in: [...new Set(mappings.map((mapping) => mapping.groupId))] } },
    select: { id: true, name: true, sourceId: true },
  });
  const byId = new Map(groups.map((group) => [group.id, group]));
  mappings.forEach((mapping, index) => {
    const group = byId.get(mapping.groupId);
    if (!group) groupMappingProblem(new UpstreamGroupMappingError('unknown-group', index, 'Group not found.'));
    else if (group.sourceId !== null) {
      groupMappingProblem(
        new UpstreamGroupMappingError(
          'source-owned-group',
          index,
          `Group "${group.name}" is synced from a directory source. Choose a group that is not.`,
        ),
      );
    }
  });
}

export async function applyUpstreamGroupMappings(
  tx: TenantClient,
  actor: ChangeActor,
  proposed: UpstreamGroupMappingsProposal,
): Promise<ReplaceGroupMappingsResult> {
  const detail = await getUpstreamDetail(tx, proposed.upstreamId);
  if (!detail) throw new ProblemError(404, 'not-found', 'Identity provider not found');
  try {
    return await replaceUpstreamGroupMappings(tx, detail, proposed.mappings, {
      userId: actor.userId,
      sourceIp: actor.sourceIp,
    });
  } catch (cause) {
    return groupMappingProblem(cause);
  }
}

// ---- Handlers ----------------------------------------------------------------

export function buildFederationChangeHandlers(options: {
  keyProvider: MasterKeyProvider;
}): PrivilegedChangeHandlers {
  const actorOf = (context: { actorUserId: string; sourceIp: string | null; requestId: string }): ChangeActor => ({
    userId: context.actorUserId,
    sourceIp: context.sourceIp,
    changeRequestId: context.requestId,
  });

  const samlConfigure: PrivilegedChangeHandler = {
    operation: SAML_CONFIGURE_OPERATION,
    changeClass: 'federation_config',
    revision: (tx, proposed) => samlConfigureRevision(tx, proposed as SamlConfigureProposal),
    async apply(tx, raw, context) {
      const proposed = raw as SamlConfigureProposal;
      await requireApplicationOfType(tx, proposed.applicationId, 'saml');
      const clash = await findSamlConfigByEntityId(tx, proposed.config.spEntityId);
      if (clash && clash.applicationId !== proposed.applicationId) {
        throw new ProblemError(
          409,
          'saml-entity-id-taken',
          'Entity ID already registered',
          `Another application already uses ${proposed.config.spEntityId}.`,
          { spEntityId: proposed.config.spEntityId, applicationId: clash.applicationId },
        );
      }
      await applySamlConfigure(tx, actorOf(context), proposed);
      return { applicationId: proposed.applicationId };
    },
    record: (result) => result as Record<string, unknown>,
  };

  const oidcConfigure: PrivilegedChangeHandler = {
    operation: OIDC_CONFIGURE_OPERATION,
    changeClass: 'federation_config',
    revision: (tx, proposed) => oidcConfigureRevision(tx, proposed as OidcConfigureProposal),
    async apply(tx, raw, context) {
      const proposed = raw as OidcConfigureProposal;
      await requireApplicationOfType(tx, proposed.applicationId, 'oidc');
      const saved = await applyOidcConfigure(tx, actorOf(context), proposed);
      // A new or rotated client secret goes to the approver, once, as the
      // direct route returns it to its caller. It is never stored.
      return {
        applicationId: proposed.applicationId,
        clientId: saved.record.clientId,
        ...(saved.clientSecret === null ? {} : { secret: saved.clientSecret }),
      };
    },
    record: (result) => {
      const { secret: _secret, ...rest } = result as Record<string, unknown>;
      return rest;
    },
  };

  const applicationSetup: PrivilegedChangeHandler = {
    operation: APPLICATION_SETUP_OPERATION,
    changeClass: 'federation_config',
    revision: (tx, proposed) => applicationSetupRevision(tx, proposed as ApplicationSetupProposal),
    async apply(tx, raw, context) {
      const created = await applyApplicationSetup(tx, actorOf(context), raw as ApplicationSetupProposal)
        .catch(applicationSetupProblem);
      return {
        applicationId: created.applicationId,
        slug: created.slug,
        ...(created.clientId === undefined ? {} : { clientId: created.clientId }),
        ...(created.clientSecret === undefined ? {} : { secret: created.clientSecret }),
      };
    },
    record: (result) => {
      const { secret: _secret, ...rest } = result as Record<string, unknown>;
      return rest;
    },
  };

  const upstreamConfigure: PrivilegedChangeHandler = {
    operation: UPSTREAM_CONFIGURE_OPERATION,
    changeClass: 'federation_config',
    revision: (tx, proposed) => upstreamConfigureRevision(tx, proposed as UpstreamConfigureProposal),
    async apply(tx, raw, context) {
      const proposed = raw as UpstreamConfigureProposal;
      let clientSecret: string | undefined;
      if (proposed.secretHeld) {
        const held = await getSecret(tx, options.keyProvider, heldSecretName(context.requestId));
        if (held === null) {
          throw new ProblemError(
            409,
            'held-secret-missing',
            'Client secret not found',
            'The client secret sent with this request is gone. Reject it and ask for the change again.',
          );
        }
        clientSecret = held;
      }
      const saved = await applyUpstreamConfigure(tx, options.keyProvider, actorOf(context), {
        ...proposed.upstream,
        ...(clientSecret === undefined ? {} : { clientSecret }),
      });
      return { upstreamId: saved.id };
    },
    record: (result) => result as Record<string, unknown>,
  };

  const upstreamGroupMappings: PrivilegedChangeHandler = {
    operation: UPSTREAM_GROUP_MAPPINGS_OPERATION,
    changeClass: 'federation_config',
    revision: (tx, proposed) => upstreamGroupMappingsRevision(tx, proposed as UpstreamGroupMappingsProposal),
    async apply(tx, raw, context) {
      const proposed = raw as UpstreamGroupMappingsProposal;
      const result = await applyUpstreamGroupMappings(tx, actorOf(context), proposed);
      return {
        upstreamId: proposed.upstreamId,
        added: result.added,
        removed: result.removed,
        membershipsRemoved: result.membershipsRemoved,
      };
    },
    record: (result) => result as Record<string, unknown>,
  };

  return {
    [SAML_CONFIGURE_OPERATION]: samlConfigure,
    [OIDC_CONFIGURE_OPERATION]: oidcConfigure,
    [APPLICATION_SETUP_OPERATION]: applicationSetup,
    [UPSTREAM_CONFIGURE_OPERATION]: upstreamConfigure,
    [UPSTREAM_GROUP_MAPPINGS_OPERATION]: upstreamGroupMappings,
  };
}
