import { withTenant, type TenantClient } from '@syntra/db';
import { currentTenant } from '../tenant-context.js';
import { deleteSecret, getSecret, putSecret } from '../vault/vault-service.js';
import { recordEvent } from '../audit/audit-service.js';
import { removeUpstreamMemberships, type GroupMappingActor } from './group-mapping.js';
import type { MasterKeyProvider } from '../vault/master-key.js';

export type UpstreamProtocol = 'saml' | 'oidc';

export interface UpstreamIdpRecord {
  id: string;
  slug: string;
  name: string;
  protocol: UpstreamProtocol;
  enabled: boolean;
  issuerUrl: string | null;
  clientId: string | null;
  scopes: string[];
  idpEntityId: string | null;
  ssoUrl: string | null;
  idpSloUrl: string | null;
  ssoBinding: 'HTTP-Redirect' | 'HTTP-POST';
  idpCertificates: string[];
  wantAssertionsSigned: boolean;
  loginAttribute: string;
  emailAttribute: string;
  displayNameAttribute: string;
  groupsAttribute: string | null;
  createUsers: boolean;
  allowLoginAdoption: boolean;
  refreshOnLogin: boolean;
  defaultOrgUnitId: string | null;
}

const toRecord = (row: Record<string, unknown>): UpstreamIdpRecord => ({
  id: row.id as string,
  slug: row.slug as string,
  name: row.name as string,
  protocol: row.protocol === 'saml' ? 'saml' : 'oidc',
  enabled: row.enabled as boolean,
  issuerUrl: (row.issuerUrl as string | null) ?? null,
  clientId: (row.clientId as string | null) ?? null,
  scopes: row.scopes as string[],
  idpEntityId: (row.idpEntityId as string | null) ?? null,
  ssoUrl: (row.ssoUrl as string | null) ?? null,
  idpSloUrl: (row.idpSloUrl as string | null) ?? null,
  ssoBinding: row.ssoBinding === 'HTTP-POST' ? 'HTTP-POST' : 'HTTP-Redirect',
  idpCertificates: row.idpCertificates as string[],
  wantAssertionsSigned: row.wantAssertionsSigned as boolean,
  loginAttribute: row.loginAttribute as string,
  emailAttribute: row.emailAttribute as string,
  displayNameAttribute: row.displayNameAttribute as string,
  groupsAttribute: (row.groupsAttribute as string | null) ?? null,
  createUsers: row.createUsers as boolean,
  // `=== true`, not a cast. A cast turns undefined — a row read before the
  // column existed, a projection that forgot it — into undefined, and
  // `if (!upstream.allowLoginAdoption)` would then read as false by accident
  // rather than by decision. This makes the safe answer the one you get when
  // anything at all has gone wrong.
  allowLoginAdoption: row.allowLoginAdoption === true,
  refreshOnLogin: row.refreshOnLogin as boolean,
  defaultOrgUnitId: (row.defaultOrgUnitId as string | null) ?? null,
});

export type UpstreamInput = Omit<UpstreamIdpRecord, 'id'> & {
  /** Written to the vault, never to a column. */
  clientSecret?: string | undefined;
};

export async function upsertUpstream(
  tx: TenantClient,
  provider: MasterKeyProvider,
  input: UpstreamInput,
): Promise<UpstreamIdpRecord> {
  const tenantId = await currentTenant(tx);
  const { clientSecret, ...fields } = input;
  const secretName = `upstream:${input.slug}:client_secret`;

  if (clientSecret !== undefined) {
    // AES-GCM wrapping only — microseconds, so it belongs inside the same
    // transaction as the row that names it. A row naming a secret that was
    // never written is an upstream that cannot complete a token exchange.
    await putSecret(tx, provider, secretName, clientSecret);
  }

  const row = await tx.upstreamIdp.upsert({
    where: { tenantId_slug: { tenantId, slug: input.slug } },
    create: {
      tenantId,
      ...fields,
      ...(clientSecret !== undefined ? { clientSecretName: secretName } : {}),
    },
    update: {
      ...fields,
      ...(clientSecret !== undefined ? { clientSecretName: secretName } : {}),
    },
  });
  return toRecord(row as unknown as Record<string, unknown>);
}

export async function listUpstreams(tx: TenantClient): Promise<UpstreamIdpRecord[]> {
  const rows = await tx.upstreamIdp.findMany({ orderBy: { name: 'asc' } });
  return rows.map((row) => toRecord(row as unknown as Record<string, unknown>));
}

export async function findUpstream(
  tenantId: string,
  id: string,
): Promise<UpstreamIdpRecord | null> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.upstreamIdp.findFirst({ where: { id, enabled: true } });
    return row ? toRecord(row as unknown as Record<string, unknown>) : null;
  });
}

export async function findUpstreamBySlug(
  tenantId: string,
  slug: string,
): Promise<UpstreamIdpRecord | null> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.upstreamIdp.findFirst({ where: { slug, enabled: true } });
    return row ? toRecord(row as unknown as Record<string, unknown>) : null;
  });
}

/** Internal only. No route returns this value. */
export async function upstreamClientSecret(
  tenantId: string,
  provider: MasterKeyProvider,
  upstreamId: string,
): Promise<string | null> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.upstreamIdp.findUnique({ where: { id: upstreamId } });
    if (!row?.clientSecretName) return null;
    return getSecret(tx, provider, row.clientSecretName);
  });
}

/** One provider for the console, enabled or not, with what hangs off it. */
export interface UpstreamIdpDetail extends UpstreamIdpRecord {
  /** Whether a client secret is stored. Never the secret, nor its name. */
  hasClientSecret: boolean;
  /** Accounts linked to a subject of this provider. */
  linkCount: number;
  /** Group memberships this provider's mappings gave. */
  membershipCount: number;
  /** Sign-in routing rules that send sign-ins here. */
  routingRules: Array<{ id: string; name: string; enabled: boolean }>;
}

/** Any provider of the tenant by id, enabled or not. For administration. */
export async function getUpstreamDetail(
  tx: TenantClient,
  id: string,
): Promise<UpstreamIdpDetail | null> {
  const row = await tx.upstreamIdp.findUnique({ where: { id } });
  if (!row) return null;
  const [linkCount, membershipCount, routingRules] = await Promise.all([
    tx.upstreamLink.count({ where: { upstreamIdpId: id } }),
    tx.groupMembership.count({ where: { origin: 'upstream', upstreamIdpId: id } }),
    tx.authPolicyRule.findMany({
      where: { outcome: 'federate', upstreamIdpId: id },
      select: { id: true, name: true, enabled: true },
      orderBy: { position: 'asc' },
    }),
  ]);
  return {
    ...toRecord(row as unknown as Record<string, unknown>),
    hasClientSecret: row.clientSecretName !== null,
    linkCount,
    membershipCount,
    routingRules,
  };
}

export class UpstreamDeleteError extends Error {
  constructor(
    readonly code: 'routing-rules' | 'counts-changed',
    message: string,
  ) {
    super(message);
    this.name = 'UpstreamDeleteError';
  }
}

/**
 * Removes a provider, its links, its group mappings, the memberships those
 * mappings gave, and its client secret.
 *
 * Refused while a routing rule still sends sign-ins to it, and when the
 * counts the administrator was shown have moved since. The accounts stay:
 * an account is a record, and one whose password lived at this provider
 * needs a password reset or another provider before it can sign in again.
 */
export async function deleteUpstream(
  tx: TenantClient,
  id: string,
  acknowledged: { links: number; memberships: number },
  actor: GroupMappingActor,
): Promise<UpstreamIdpDetail | null> {
  const detail = await getUpstreamDetail(tx, id);
  if (!detail) return null;

  if (detail.routingRules.length > 0) {
    const names = detail.routingRules.map((rule) => `"${rule.name}"`).join(', ');
    throw new UpstreamDeleteError(
      'routing-rules',
      `Sign-in rule ${names} sends sign-ins to "${detail.name}". Delete the rule first.`,
    );
  }
  if (
    detail.linkCount !== acknowledged.links ||
    detail.membershipCount !== acknowledged.memberships
  ) {
    throw new UpstreamDeleteError(
      'counts-changed',
      `"${detail.name}" now has ${detail.linkCount} linked accounts and ${detail.membershipCount} group memberships. Check them and confirm again.`,
    );
  }

  // Audited per group before the rows go; the foreign key would take them
  // silently otherwise.
  await removeUpstreamMemberships(tx, detail, null, actor, 'upstream_deleted');

  const row = await tx.upstreamIdp.findUnique({
    where: { id },
    select: { clientSecretName: true },
  });
  await tx.upstreamIdp.delete({ where: { id } });
  if (row?.clientSecretName) await deleteSecret(tx, row.clientSecretName);

  await recordEvent(tx, {
    actorUserId: actor.userId,
    action: 'access.upstream_deleted',
    targetType: 'UpstreamIdp',
    targetId: id,
    outcome: 'success',
    sourceIp: actor.sourceIp,
    payload: {
      slug: detail.slug,
      name: detail.name,
      protocol: detail.protocol,
      linksRemoved: detail.linkCount,
      membershipsRemoved: detail.membershipCount,
    },
  });
  return detail;
}
