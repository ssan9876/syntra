import { prisma, withTenant, TENANT_DELETED_STATUS, type TenantClient } from '@syntra/db';
import { currentTenant } from '../../tenant-context.js';

/**
 * What a person entry's attributes can be filled from. `uid` is not in the
 * mapping: it is always the login, because the bind DN is built from it.
 */
export const LDAP_SOURCE_FIELDS = ['login', 'email', 'displayName', 'givenName', 'familyName', 'externalId'] as const;
export type LdapSourceField = (typeof LDAP_SOURCE_FIELDS)[number];

export type LdapAttributeMapping = Record<string, LdapSourceField>;

export const DEFAULT_LDAP_ATTRIBUTE_MAPPING: LdapAttributeMapping = {
  cn: 'displayName',
  sn: 'familyName',
  givenName: 'givenName',
  mail: 'email',
  displayName: 'displayName',
};

/** Names the directory sets itself and a mapping may not override. */
export const RESERVED_LDAP_ATTRIBUTES = ['objectclass', 'uid', 'memberof', 'member', 'entryuuid', 'dn'];

const ATTRIBUTE_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const MAX_MAPPED_ATTRIBUTES = 32;

export class LdapConfigError extends Error {
  constructor(
    readonly field: 'baseDn' | 'attributeMapping',
    message: string,
  ) {
    super(message);
    this.name = 'LdapConfigError';
  }
}

/** Throws LdapConfigError naming the first problem. */
export function validateAttributeMapping(mapping: Record<string, string>): LdapAttributeMapping {
  const entries = Object.entries(mapping);
  if (entries.length > MAX_MAPPED_ATTRIBUTES) {
    throw new LdapConfigError('attributeMapping', `At most ${MAX_MAPPED_ATTRIBUTES} attributes.`);
  }
  const seen = new Set<string>();
  for (const [name, source] of entries) {
    if (!ATTRIBUTE_NAME.test(name)) throw new LdapConfigError('attributeMapping', `"${name}" is not a valid attribute name.`);
    const lower = name.toLowerCase();
    if (RESERVED_LDAP_ATTRIBUTES.includes(lower)) throw new LdapConfigError('attributeMapping', `"${name}" is set by Syntra.`);
    if (seen.has(lower)) throw new LdapConfigError('attributeMapping', `"${name}" appears twice.`);
    seen.add(lower);
    if (!(LDAP_SOURCE_FIELDS as readonly string[]).includes(source)) {
      throw new LdapConfigError('attributeMapping', `"${source}" is not a person field.`);
    }
  }
  return mapping as LdapAttributeMapping;
}

/** `dc=<tenant-slug>,dc=syntra`, or `dc=<app-slug>,dc=<tenant-slug>,dc=syntra` once that is taken. */
export function defaultBaseDn(tenantSlug: string, appSlug: string, taken: (dn: string) => boolean): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const tenantWide = `dc=${clean(tenantSlug)},dc=syntra`;
  return taken(tenantWide) ? `dc=${clean(appSlug)},${tenantWide}` : tenantWide;
}

export interface LdapConfigView {
  applicationId: string;
  baseDn: string;
  attributeMapping: LdapAttributeMapping;
  primaryPasswordAllowed: boolean;
}

export async function findLdapConfig(tx: TenantClient, applicationId: string): Promise<LdapConfigView | null> {
  const row = await tx.ldapConfig.findUnique({ where: { applicationId } });
  if (!row) return null;
  const policy = await tx.authPolicy.findFirst({ select: { ldapPrimaryPasswordAppIds: true } });
  return {
    applicationId,
    baseDn: row.baseDn,
    attributeMapping: row.attributeMapping as LdapAttributeMapping,
    primaryPasswordAllowed: policy?.ldapPrimaryPasswordAppIds.includes(applicationId) ?? false,
  };
}

/**
 * Writes an application's LDAP settings. `baseDnNormalized` comes from the
 * caller, which holds the DN parser (`@syntra/protocols`).
 *
 * The base DN is unique across the installation, because it is what chooses
 * the application, and so the tenant, for an LDAP connection. A clash is
 * reported without naming the other holder, which may be another tenant;
 * `isLdapBaseDnTaken` is the readable check before this, the unique index the
 * guarantee.
 */
export async function upsertLdapConfig(
  tx: TenantClient,
  applicationId: string,
  input: { baseDn: string; baseDnNormalized: string; attributeMapping: Record<string, string> },
): Promise<LdapConfigView> {
  const tenantId = await currentTenant(tx);
  const mapping = validateAttributeMapping(input.attributeMapping);
  try {
    await tx.ldapConfig.upsert({
      where: { applicationId },
      create: { tenantId, applicationId, baseDn: input.baseDn, baseDnNormalized: input.baseDnNormalized, attributeMapping: mapping },
      update: { baseDn: input.baseDn, baseDnNormalized: input.baseDnNormalized, attributeMapping: mapping },
    });
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') {
      throw new LdapConfigError('baseDn', `Base DN ${input.baseDn} is already in use.`);
    }
    throw err;
  }
  return (await findLdapConfig(tx, applicationId))!;
}

/**
 * Whether the per-application primary-password switch is on. Kept on the
 * sign-in policy, beside the rules it sits with in the console.
 */
export async function setLdapPrimaryPasswordAllowed(
  tx: TenantClient,
  applicationId: string,
  allowed: boolean,
): Promise<void> {
  const tenantId = await currentTenant(tx);
  const policy = await tx.authPolicy.findFirst({ select: { id: true, ldapPrimaryPasswordAppIds: true } });
  const current = new Set(policy?.ldapPrimaryPasswordAppIds ?? []);
  if (allowed) current.add(applicationId);
  else current.delete(applicationId);
  if (policy) {
    await tx.authPolicy.update({ where: { id: policy.id }, data: { ldapPrimaryPasswordAppIds: [...current] } });
  } else {
    await tx.authPolicy.create({ data: { tenantId, ldapPrimaryPasswordAppIds: [...current] } });
  }
}

export interface LdapApplicationRoute {
  tenantId: string;
  applicationId: string;
  baseDn: string;
  baseDnNormalized: string;
}

/**
 * Every active LDAP application in every active tenant: what the listener
 * matches a bind DN against.
 *
 * Read tenant by tenant under `withTenant`, because LdapConfig is behind
 * row-level security like every tenant table; nothing here reads across
 * tenants in one query.
 */
export async function listLdapApplicationRoutes(): Promise<LdapApplicationRoute[]> {
  const tenants = await prisma.tenant.findMany({
    where: { status: 'active' },
    select: { id: true },
  });
  const routes: LdapApplicationRoute[] = [];
  for (const tenant of tenants) {
    const rows = await withTenant(tenant.id, (tx) =>
      tx.ldapConfig.findMany({
        where: { application: { status: 'active', type: 'ldap' } },
        select: { applicationId: true, baseDn: true, baseDnNormalized: true },
      }),
    );
    for (const row of rows) routes.push({ tenantId: tenant.id, ...row });
  }
  return routes;
}

/**
 * Whether another application, in any tenant, holds this base DN. Read per
 * tenant for the same reason as `listLdapApplicationRoutes`; the unique index
 * is the guarantee and this is the readable refusal before it. Call it outside
 * a transaction: it opens one per tenant.
 */
export async function isLdapBaseDnTaken(baseDnNormalized: string, applicationId: string): Promise<boolean> {
  const tenants = await prisma.tenant.findMany({
    where: { status: { not: TENANT_DELETED_STATUS } },
    select: { id: true },
  });
  for (const tenant of tenants) {
    const clash = await withTenant(tenant.id, (tx) =>
      tx.ldapConfig.findFirst({ where: { baseDnNormalized, NOT: { applicationId } }, select: { id: true } }),
    );
    if (clash) return true;
  }
  return false;
}

/** Every base DN this tenant's LDAP applications use, normalised. */
export async function tenantLdapBaseDns(tx: TenantClient): Promise<string[]> {
  const rows = await tx.ldapConfig.findMany({ select: { baseDnNormalized: true } });
  return rows.map((r) => r.baseDnNormalized);
}
