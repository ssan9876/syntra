import { randomBytes, randomUUID } from 'node:crypto';
import { prisma, withTenant, type TenantClient } from '@syntra/db';
import { currentTenant } from '../../tenant-context.js';
import type { MasterKeyProvider } from '../../vault/master-key.js';
import { deleteSecret, getSecret, putSecret } from '../../vault/vault-service.js';

/**
 * RADIUS applications: their settings, and the clients (NAS) allowed to ask.
 *
 * A client's shared secret is generated here, sealed in the vault as a
 * `Secret` named `radius-client/<id>`, and returned once. Nothing reads it
 * back out but the listener, which needs the value itself to verify packets.
 */

/** Attributes an Access-Accept may carry. Nothing else is sent. */
export const RADIUS_REPLY_ATTRIBUTES = ['Class', 'Filter-Id', 'Session-Timeout', 'Idle-Timeout'] as const;
export type RadiusReplyAttributeName = (typeof RADIUS_REPLY_ATTRIBUTES)[number];
/** Attributes a group can add. */
export const RADIUS_GROUP_ATTRIBUTES: readonly RadiusReplyAttributeName[] = ['Class', 'Filter-Id'];
const NUMERIC: readonly RadiusReplyAttributeName[] = ['Session-Timeout', 'Idle-Timeout'];
export const MAX_RADIUS_REPLY_ATTRIBUTES = 32;
export const MAX_RADIUS_CLIENTS_PER_APP = 50;
export const RADIUS_CLIENT_NAME_MAX = 100;

// A type, not an interface: Prisma's JSON input needs the implicit index signature.
export type RadiusReplyAttribute = {
  attribute: RadiusReplyAttributeName;
  value: string;
  /** Sent only to members of this group; null sends it to everyone. */
  groupId: string | null;
};

export class RadiusConfigError extends Error {
  constructor(
    readonly field: 'replyAttributes' | 'name' | 'address' | 'clients',
    message: string,
  ) {
    super(message);
    this.name = 'RadiusConfigError';
  }
}

export interface RadiusClientView {
  id: string;
  name: string;
  address: string;
  createdAt: Date;
  secretSetAt: Date;
}

export interface RadiusConfigView {
  applicationId: string;
  primaryPasswordAllowed: boolean;
  totpRequired: boolean;
  replyAttributes: RadiusReplyAttribute[];
  clients: RadiusClientView[];
}

const range = (from: string, to: string) =>
  Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i));

/** Letters and digits without look-alikes (I, O, i, l, o, 0, 1): 55 characters; 40 of them is about 231 bits. */
const CHARACTERS = [...range('A', 'Z'), ...range('a', 'z'), ...range('2', '9')].filter((c) => !'IOilo'.includes(c));
/** The largest multiple of the alphabet's size below 256: bytes from it up are rejected. */
const UNBIASED_BELOW = 256 - (256 % CHARACTERS.length);
export const RADIUS_SECRET_LENGTH = 40;

/** A new shared secret: 40 random characters. */
export function generateRadiusSecret(): string {
  const out: string[] = [];
  while (out.length < RADIUS_SECRET_LENGTH) {
    for (const byte of randomBytes(64)) {
      // Rejection sampling keeps every character equally likely.
      if (byte < UNBIASED_BELOW && out.length < RADIUS_SECRET_LENGTH) out.push(CHARACTERS[byte % CHARACTERS.length]!);
    }
  }
  return out.join('');
}

const secretNameFor = (clientId: string) => `radius-client/${clientId}`;

/** Throws RadiusConfigError naming the first problem. */
export async function validateReplyAttributes(tx: TenantClient, list: RadiusReplyAttribute[]): Promise<RadiusReplyAttribute[]> {
  if (list.length > MAX_RADIUS_REPLY_ATTRIBUTES) {
    throw new RadiusConfigError('replyAttributes', `At most ${MAX_RADIUS_REPLY_ATTRIBUTES} reply attributes.`);
  }
  const groupIds = [...new Set(list.flatMap((a) => (a.groupId ? [a.groupId] : [])))];
  const groups = groupIds.length === 0 ? [] : await tx.group.findMany({ where: { id: { in: groupIds } }, select: { id: true } });
  const known = new Set(groups.map((g) => g.id));
  return list.map((entry) => {
    if (!(RADIUS_REPLY_ATTRIBUTES as readonly string[]).includes(entry.attribute)) {
      throw new RadiusConfigError('replyAttributes', `${entry.attribute} is not an attribute Syntra sends.`);
    }
    const value = entry.value.trim();
    if (value.length === 0 || Buffer.byteLength(value, 'utf8') > 253) {
      throw new RadiusConfigError('replyAttributes', `${entry.attribute} value must be 1 to 253 bytes.`);
    }
    if (NUMERIC.includes(entry.attribute) && !(/^\d{1,10}$/.test(value) && Number(value) >= 1 && Number(value) <= 2_147_483_647)) {
      throw new RadiusConfigError('replyAttributes', `${entry.attribute} must be a number of seconds.`);
    }
    if (entry.groupId !== null) {
      if (!RADIUS_GROUP_ATTRIBUTES.includes(entry.attribute)) {
        throw new RadiusConfigError('replyAttributes', `${entry.attribute} cannot depend on a group. Use Class or Filter-Id.`);
      }
      if (!known.has(entry.groupId)) throw new RadiusConfigError('replyAttributes', `Group ${entry.groupId} not found.`);
    }
    return { attribute: entry.attribute, value, groupId: entry.groupId };
  });
}

function asReplyAttributes(value: unknown): RadiusReplyAttribute[] {
  return Array.isArray(value) ? (value as RadiusReplyAttribute[]) : [];
}

export async function findRadiusConfig(tx: TenantClient, applicationId: string): Promise<RadiusConfigView | null> {
  const row = await tx.radiusConfig.findUnique({ where: { applicationId } });
  if (!row) return null;
  const clients = await tx.radiusClient.findMany({
    where: { applicationId },
    orderBy: { name: 'asc' },
    select: { id: true, name: true, address: true, createdAt: true, secretSetAt: true },
  });
  return {
    applicationId,
    primaryPasswordAllowed: row.primaryPasswordAllowed,
    totpRequired: row.totpRequired,
    replyAttributes: asReplyAttributes(row.replyAttributes),
    clients,
  };
}

export async function upsertRadiusConfig(
  tx: TenantClient,
  applicationId: string,
  input: { primaryPasswordAllowed: boolean; totpRequired: boolean; replyAttributes: RadiusReplyAttribute[] },
): Promise<RadiusConfigView> {
  const tenantId = await currentTenant(tx);
  const replyAttributes = await validateReplyAttributes(tx, input.replyAttributes);
  const data = { primaryPasswordAllowed: input.primaryPasswordAllowed, totpRequired: input.totpRequired, replyAttributes };
  await tx.radiusConfig.upsert({
    where: { applicationId },
    create: { tenantId, applicationId, ...data },
    update: data,
  });
  return (await findRadiusConfig(tx, applicationId))!;
}

/**
 * Adds a client and returns its shared secret, once. `address` is canonical
 * CIDR text from the caller, which holds the parser (`@syntra/protocols`).
 */
export async function createRadiusClient(
  tx: TenantClient,
  provider: MasterKeyProvider,
  input: { applicationId: string; name: string; address: string; createdBy: string | null },
): Promise<{ client: RadiusClientView; secret: string }> {
  const tenantId = await currentTenant(tx);
  const name = input.name.trim();
  if (name.length === 0 || name.length > RADIUS_CLIENT_NAME_MAX) {
    throw new RadiusConfigError('name', `Name must be 1 to ${RADIUS_CLIENT_NAME_MAX} characters.`);
  }
  const count = await tx.radiusClient.count({ where: { applicationId: input.applicationId } });
  if (count >= MAX_RADIUS_CLIENTS_PER_APP) {
    throw new RadiusConfigError('clients', `Limit of ${MAX_RADIUS_CLIENTS_PER_APP} clients reached. Remove one first.`);
  }
  const clash = await tx.radiusClient.findFirst({ where: { applicationId: input.applicationId, name }, select: { id: true } });
  if (clash) throw new RadiusConfigError('name', `A client named ${name} already exists.`);
  const id = randomUUID();
  const secret = generateRadiusSecret();
  const secretName = secretNameFor(id);
  await putSecret(tx, provider, secretName, secret);
  const row = await tx.radiusClient.create({
    data: { id, tenantId, applicationId: input.applicationId, name, address: input.address, secretName, createdBy: input.createdBy },
    select: { id: true, name: true, address: true, createdAt: true, secretSetAt: true },
  });
  return { client: row, secret };
}

/** A new shared secret for a client, returned once. The old one stops working. */
export async function rotateRadiusClientSecret(
  tx: TenantClient,
  provider: MasterKeyProvider,
  input: { applicationId: string; clientId: string },
): Promise<{ client: RadiusClientView; secret: string } | null> {
  const row = await tx.radiusClient.findFirst({ where: { id: input.clientId, applicationId: input.applicationId } });
  if (!row) return null;
  const secret = generateRadiusSecret();
  await putSecret(tx, provider, row.secretName, secret);
  const updated = await tx.radiusClient.update({
    where: { id: row.id },
    data: { secretSetAt: new Date() },
    select: { id: true, name: true, address: true, createdAt: true, secretSetAt: true },
  });
  return { client: updated, secret };
}

export async function deleteRadiusClient(
  tx: TenantClient,
  input: { applicationId: string; clientId: string },
): Promise<RadiusClientView | null> {
  const row = await tx.radiusClient.findFirst({ where: { id: input.clientId, applicationId: input.applicationId } });
  if (!row) return null;
  await tx.radiusClient.delete({ where: { id: row.id } });
  await deleteSecret(tx, row.secretName);
  return { id: row.id, name: row.name, address: row.address, createdAt: row.createdAt, secretSetAt: row.secretSetAt };
}

/** Removes every client's sealed secret. For application deletion; the rows follow by cascade. */
export async function deleteRadiusClientSecrets(tx: TenantClient, applicationId: string): Promise<number> {
  const rows = await tx.radiusClient.findMany({ where: { applicationId }, select: { secretName: true } });
  for (const row of rows) await deleteSecret(tx, row.secretName);
  return rows.length;
}

export interface RadiusClientRoute {
  tenantId: string;
  applicationId: string;
  clientId: string;
  name: string;
  address: string;
  secretName: string;
  secretSetAt: Date;
}

/**
 * Every client of every active RADIUS application in every active tenant:
 * what the listener matches a source address against. Read tenant by tenant
 * under `withTenant`, like `listLdapApplicationRoutes`.
 */
export async function listRadiusClientRoutes(): Promise<RadiusClientRoute[]> {
  const tenants = await prisma.tenant.findMany({ where: { status: 'active' }, select: { id: true } });
  const routes: RadiusClientRoute[] = [];
  for (const tenant of tenants) {
    const rows = await withTenant(tenant.id, (tx) =>
      tx.radiusClient.findMany({
        where: { application: { status: 'active', type: 'radius', radiusConfig: { isNot: null } } },
        select: { id: true, applicationId: true, name: true, address: true, secretName: true, secretSetAt: true },
      }),
    );
    for (const row of rows) {
      routes.push({
        tenantId: tenant.id,
        applicationId: row.applicationId,
        clientId: row.id,
        name: row.name,
        address: row.address,
        secretName: row.secretName,
        secretSetAt: row.secretSetAt,
      });
    }
  }
  return routes;
}

/** A client's shared secret, unsealed. For the listener only. */
export async function readRadiusClientSecret(tenantId: string, provider: MasterKeyProvider, secretName: string): Promise<string | null> {
  return withTenant(tenantId, (tx) => getSecret(tx, provider, secretName));
}

/**
 * The attributes an Access-Accept for this login carries: every fixed one,
 * and every group one whose group the login is an active member of.
 */
export async function radiusReplyAttributesFor(
  tx: TenantClient,
  applicationId: string,
  userId: string,
): Promise<{ attribute: RadiusReplyAttributeName; value: string }[]> {
  const row = await tx.radiusConfig.findUnique({ where: { applicationId }, select: { replyAttributes: true } });
  const list = asReplyAttributes(row?.replyAttributes);
  if (list.length === 0) return [];
  const needed = [...new Set(list.flatMap((a) => (a.groupId ? [a.groupId] : [])))];
  const member =
    needed.length === 0
      ? new Set<string>()
      : new Set(
          (
            await tx.groupMembership.findMany({
              where: { userId, groupId: { in: needed }, group: { status: 'active' } },
              select: { groupId: true },
            })
          ).map((m) => m.groupId),
        );
  return list
    .filter((a) => a.groupId === null || member.has(a.groupId))
    .map((a) => ({ attribute: a.attribute, value: a.value }));
}
