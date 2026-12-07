import { randomBytes } from 'node:crypto';
import type { TenantClient } from '@syntra/db';
import { recordEvent } from '../../audit/audit-service.js';
import { hashPassword } from '../../auth/password.js';
import { currentTenant } from '../../tenant-context.js';

/** Live app passwords one login may hold for one application. */
export const MAX_APP_PASSWORDS_PER_APP = 5;
export const APP_PASSWORD_NAME_MAX = 100;
/** Application types an app password can be made for. */
export const APP_PASSWORD_APPLICATION_TYPES: readonly string[] = ['ldap', 'radius'];

export class AppPasswordError extends Error {
  constructor(
    readonly code: 'not_ldap_application' | 'too_many' | 'not_found' | 'invalid_name' | 'invalid_expiry',
    message: string,
  ) {
    super(message);
    this.name = 'AppPasswordError';
  }
}

/** No look-alikes (no i, l, o, 0): typed by hand into a NAS's settings page. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz123456789';
const PREFIX = 'sap_';
const SHAPE = /^sap_([a-z0-9]{8})_([a-z0-9]{5}(?:-[a-z0-9]{5}){4})$/;

function randomChars(count: number): string {
  return [...randomBytes(count)].map((b) => ALPHABET[b & 31]!).join('');
}

/**
 * `sap_<publicId>_<secret>`: an 8-character id that finds the row, and 25
 * characters (125 bits) in groups of five. The id is not secret; it is what
 * lets a bind check one hash instead of every app password the login holds.
 */
export function generateAppPassword(): { password: string; publicId: string } {
  const publicId = randomChars(8);
  const secret = randomChars(25);
  const grouped = [0, 5, 10, 15, 20].map((i) => secret.slice(i, i + 5)).join('-');
  return { password: `${PREFIX}${publicId}_${grouped}`, publicId };
}

/** The public id of a value shaped like an app password, or null. */
export function appPasswordPublicId(value: string): string | null {
  return SHAPE.exec(value)?.[1] ?? null;
}

export interface AppPasswordSummary {
  id: string;
  name: string;
  applicationId: string;
  applicationName: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

/** The hash is computed by the caller, outside any transaction (see `setPasswordHash`). */
export async function prepareAppPassword(): Promise<{ password: string; publicId: string; hash: string }> {
  const { password, publicId } = generateAppPassword();
  return { password, publicId, hash: await hashPassword(password) };
}

/**
 * Stores an app password already hashed by `prepareAppPassword`. The plain
 * value is the caller's to show once; it is not stored.
 */
export async function createAppPassword(
  tx: TenantClient,
  input: {
    userId: string;
    applicationId: string;
    name: string;
    publicId: string;
    hash: string;
    expiresAt: Date | null;
    createdBy: string | null;
    now?: Date;
  },
): Promise<AppPasswordSummary> {
  const tenantId = await currentTenant(tx);
  const now = input.now ?? new Date();
  const name = input.name.trim();
  if (name.length === 0 || name.length > APP_PASSWORD_NAME_MAX) {
    throw new AppPasswordError('invalid_name', `Name must be 1 to ${APP_PASSWORD_NAME_MAX} characters.`);
  }
  if (input.expiresAt && input.expiresAt <= now) {
    throw new AppPasswordError('invalid_expiry', 'Expiry must be in the future.');
  }
  const app = await tx.application.findUnique({
    where: { id: input.applicationId },
    select: { id: true, name: true, type: true, status: true },
  });
  if (!app || !APP_PASSWORD_APPLICATION_TYPES.includes(app.type) || app.status !== 'active') {
    throw new AppPasswordError('not_ldap_application', 'Application is not an active LDAP or RADIUS application.');
  }
  const live = await tx.appPassword.count({
    where: liveWhere(input.userId, input.applicationId, now),
  });
  if (live >= MAX_APP_PASSWORDS_PER_APP) {
    throw new AppPasswordError('too_many', `Limit of ${MAX_APP_PASSWORDS_PER_APP} app passwords for ${app.name} reached. Revoke one first.`);
  }
  const row = await tx.appPassword.create({
    data: {
      tenantId,
      userId: input.userId,
      applicationId: input.applicationId,
      name,
      publicId: input.publicId,
      hash: input.hash,
      expiresAt: input.expiresAt,
      createdBy: input.createdBy,
    },
  });
  await recordEvent(tx, {
    actorUserId: input.createdBy,
    action: 'app_password.created',
    targetType: 'AppPassword',
    targetId: row.id,
    outcome: 'success',
    sourceIp: null,
    payload: { userId: input.userId, applicationId: app.id, name, expiresAt: input.expiresAt?.toISOString() ?? null },
  });
  return { ...summary(row), applicationName: app.name };
}

function summary(row: {
  id: string;
  name: string;
  applicationId: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}): Omit<AppPasswordSummary, 'applicationName'> {
  return {
    id: row.id,
    name: row.name,
    applicationId: row.applicationId,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

export function liveWhere(userId: string, applicationId: string, now: Date) {
  return {
    userId,
    applicationId,
    revokedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
}

/** One login's app passwords, revoked ones included, newest first. */
export async function listAppPasswords(tx: TenantClient, userId: string): Promise<AppPasswordSummary[]> {
  const rows = await tx.appPassword.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    include: { application: { select: { name: true } } },
    take: 200,
  });
  return rows.map((row) => ({ ...summary(row), applicationName: row.application.name }));
}

/**
 * Revokes one app password. `userId` scopes the lookup to its holder, so a
 * person cannot revoke somebody else's by guessing an id.
 */
export async function revokeAppPassword(
  tx: TenantClient,
  input: { id: string; userId: string; actorUserId: string | null; now?: Date },
): Promise<void> {
  const row = await tx.appPassword.findFirst({ where: { id: input.id, userId: input.userId } });
  if (!row) throw new AppPasswordError('not_found', 'App password not found.');
  if (row.revokedAt) return;
  await tx.appPassword.update({ where: { id: row.id }, data: { revokedAt: input.now ?? new Date() } });
  await recordEvent(tx, {
    actorUserId: input.actorUserId,
    action: 'app_password.revoked',
    targetType: 'AppPassword',
    targetId: row.id,
    outcome: 'success',
    sourceIp: null,
    payload: { userId: row.userId, applicationId: row.applicationId, name: row.name },
  });
}

/**
 * The one app password a bind can be checked against: found by its public
 * id, and only if it is not revoked and belongs to this login and
 * application. An expired one is returned with its `expiresAt`: the bind
 * checks it and refuses it, and its audit event says it expired.
 */
export async function findAppPasswordForBind(
  tx: TenantClient,
  input: { publicId: string; userId: string; applicationId: string },
): Promise<{ id: string; hash: string; lastUsedAt: Date | null; expiresAt: Date | null } | null> {
  return tx.appPassword.findFirst({
    where: { publicId: input.publicId, userId: input.userId, applicationId: input.applicationId, revokedAt: null },
    select: { id: true, hash: true, lastUsedAt: true, expiresAt: true },
  });
}

/**
 * Whether the app password a connection bound with still works: live, its
 * login active, its application active. One indexed read, made on every
 * search.
 */
export async function appPasswordStillLive(tx: TenantClient, id: string, now: Date): Promise<boolean> {
  const row = await tx.appPassword.findFirst({
    where: {
      id,
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      user: { status: 'active' },
      application: { status: 'active', type: 'ldap' },
    },
    select: { id: true },
  });
  return row !== null;
}

/** At most once a minute, like `ApiToken.lastUsedAt`. */
export async function touchAppPassword(
  tx: TenantClient,
  row: { id: string; lastUsedAt: Date | null },
  now: Date,
): Promise<void> {
  if (row.lastUsedAt && now.getTime() - row.lastUsedAt.getTime() < 60_000) return;
  await tx.appPassword.update({ where: { id: row.id }, data: { lastUsedAt: now } });
}
