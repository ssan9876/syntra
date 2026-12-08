import { randomBytes, randomUUID } from 'node:crypto';
import { withTenant, type TenantClient } from '@syntra/db';
import { recordEvent } from '../../audit/audit-service.js';
import { LIVE_GRANT_STATUSES } from '../../automate/types.js';
import type { MasterKeyProvider } from '../../vault/master-key.js';
import { applicableAssignments } from '../resolve.js';
import { SshKeyError, encodeKrl, fingerprint, parsePublicKey, publicKeyLine, signCertificate } from './openssh.js';
import { ensureSshCa, sshCaBlobsByKid } from './ssh-ca-service.js';
import { extensionsFor, findSshConfig, principalsFor, SSH_MAX_LIFETIME_MINUTES } from './ssh-config-service.js';

/**
 * Issuing, listing and revoking SSH user certificates.
 *
 * The caller has already run `authorize()` for the application (assignment,
 * sign-in policy, step-up). This re-checks the assignment in its own read,
 * because the certificate's end depends on which assignment gives it.
 */

export class SshCertificateError extends Error {
  constructor(
    readonly code: 'invalid_key' | 'not_ssh_application' | 'not_assigned' | 'user_inactive' | 'no_principals' | 'not_found',
    message: string,
    readonly keyCode?: SshKeyError['code'],
  ) {
    super(message);
    this.name = 'SshCertificateError';
  }
}

/** Certificates start this far in the past, for servers whose clocks run slow. */
const BACKDATE_MS = 5 * 60_000;
/** A revoked certificate stays in the revoked keys this long past its end, for clocks that run slow. */
const KRL_GRACE_MS = 60 * 60_000;

export interface AccessWindow {
  assigned: boolean;
  /** When the access ends, if every assignment giving it comes from an access grant with an end. */
  endsAt: Date | null;
}

/**
 * Whether the user holds the application, and until when.
 *
 * An assignment written by an access grant (a request for hours or days) ends
 * with the grant: its row is in the grant's `writtenRowIds`. A group
 * assignment ends with a grant when the user's membership of the group was
 * written by one. Any other path is open-ended, and then so is the access.
 */
export async function accessWindow(tx: TenantClient, userId: string, applicationId: string): Promise<AccessWindow> {
  const rows = await applicableAssignments(tx, userId, applicationId);
  if (rows.length === 0) return { assigned: false, endsAt: null };
  let latest: Date | null = null;
  for (const row of rows) {
    let rowId: string | null = null;
    if (row.subjectType === 'user') rowId = row.id;
    else if (row.subjectType === 'group' && row.groupId) {
      const membership = await tx.groupMembership.findUnique({
        where: { groupId_userId: { groupId: row.groupId, userId } },
        select: { id: true },
      });
      rowId = membership?.id ?? null;
    }
    if (rowId === null) return { assigned: true, endsAt: null };
    const grants = await tx.accessGrant.findMany({
      where: { status: { in: [...LIVE_GRANT_STATUSES] }, writtenRowIds: { has: rowId } },
      select: { endsAt: true },
    });
    if (grants.length === 0 || grants.some((g) => g.endsAt === null)) return { assigned: true, endsAt: null };
    for (const grant of grants) {
      if (latest === null || grant.endsAt! > latest) latest = grant.endsAt!;
    }
  }
  return { assigned: true, endsAt: latest };
}

export interface IssueSshCertificateInput {
  userId: string;
  applicationId: string;
  /** One line of an OpenSSH `.pub` file. */
  publicKey: string;
  /** Asked for; capped by the application's maximum and the access's end. */
  lifetimeMinutes?: number | undefined;
  sourceIp: string | null;
  now?: Date | undefined;
}

export interface IssuedSshCertificate {
  id: string;
  serial: bigint;
  keyId: string;
  principals: string[];
  validAfter: Date;
  validBefore: Date;
  extensions: string[];
  sourceAddresses: string[];
  publicKeyType: string;
  publicKeyFingerprint: string;
  caKid: string;
  /** Whether an access grant's end set `validBefore`. */
  limitedByAccessEnd: boolean;
  /** The `-cert.pub` file's one line. */
  certificate: string;
}

async function auditRefusal(
  tx: TenantClient,
  input: IssueSshCertificateInput,
  reason: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await recordEvent(tx, {
    actorUserId: input.userId,
    action: 'ssh.certificate_issued',
    targetType: 'Application',
    targetId: input.applicationId,
    outcome: 'failure',
    sourceIp: input.sourceIp,
    payload: { reason, ...extra },
  });
}

const randomSerial = (): bigint => {
  // Below 2^63 so it fits a signed BIGINT, and never 0.
  const value = randomBytes(8).readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return value === 0n ? 1n : value;
};

/**
 * Signs a certificate for one person and one SSH application, and records it.
 * Every refusal and every issue is audited as `ssh.certificate_issued`.
 */
export async function issueSshCertificate(
  tenantId: string,
  provider: MasterKeyProvider,
  input: IssueSshCertificateInput,
): Promise<IssuedSshCertificate> {
  const now = input.now ?? new Date();

  let subject;
  try {
    subject = parsePublicKey(input.publicKey);
  } catch (err) {
    if (!(err instanceof SshKeyError)) throw err;
    await withTenant(tenantId, (tx) => auditRefusal(tx, input, 'invalid_key', { keyError: err.code }));
    throw new SshCertificateError('invalid_key', err.message, err.code);
  }

  const refuse = (code: 'not_ssh_application' | 'user_inactive' | 'not_assigned' | 'no_principals', message: string) =>
    ({ ok: false as const, code, message });
  const found = await withTenant(tenantId, async (tx) => {
    const application = await tx.application.findUnique({
      where: { id: input.applicationId },
      select: { type: true, status: true, slug: true },
    });
    const config = await findSshConfig(tx, input.applicationId);
    if (!application || application.type !== 'ssh' || application.status !== 'active' || !config) {
      return refuse('not_ssh_application', 'Application is not an SSH application.');
    }
    const user = await tx.user.findUnique({
      where: { id: input.userId },
      select: { login: true, email: true, status: true, personId: true },
    });
    if (!user || user.status !== 'active') return refuse('user_inactive', 'Account is not active.');
    const window = await accessWindow(tx, input.userId, input.applicationId);
    if (!window.assigned || (window.endsAt !== null && window.endsAt <= now)) {
      return refuse('not_assigned', 'Not assigned to this application.');
    }
    const person = user.personId
      ? await tx.person.findUnique({ where: { id: user.personId }, select: { externalId: true } })
      : null;
    const principals = principalsFor(config, {
      login: user.login,
      email: user.email,
      externalId: person?.externalId ?? null,
      application: application.slug,
    });
    if (principals.length === 0) return refuse('no_principals', `No principals for ${user.login}.`);
    return { ok: true as const, config, user, window, principals };
  });
  if (!found.ok) {
    // In a transaction of its own: the read above wrote nothing to keep.
    await withTenant(tenantId, (tx) => auditRefusal(tx, input, found.code));
    throw new SshCertificateError(found.code, found.message);
  }
  const read = found;

  const maxMinutes = Math.min(read.config.maxLifetimeMinutes, SSH_MAX_LIFETIME_MINUTES);
  const askedMinutes =
    input.lifetimeMinutes !== undefined && Number.isInteger(input.lifetimeMinutes) && input.lifetimeMinutes > 0
      ? Math.min(input.lifetimeMinutes, maxMinutes)
      : maxMinutes;
  let validBefore = new Date(now.getTime() + askedMinutes * 60_000);
  const limitedByAccessEnd = read.window.endsAt !== null && read.window.endsAt < validBefore;
  if (limitedByAccessEnd) validBefore = read.window.endsAt!;
  // Whole seconds, as the certificate carries them.
  validBefore = new Date(Math.floor(validBefore.getTime() / 1000) * 1000);
  const validAfter = new Date(Math.floor((now.getTime() - BACKDATE_MS) / 1000) * 1000);

  // Outside any transaction: the first issue in a tenant makes the CA.
  const ca = await ensureSshCa(tenantId, provider, { now });
  const id = randomUUID();
  const keyId = `${read.user.login}:${id}`;
  const extensions = extensionsFor(read.config);
  const keyFingerprint = fingerprint(subject.blob);

  for (let attempt = 0; ; attempt += 1) {
    const serial = randomSerial();
    const blob = signCertificate(
      {
        subject,
        serial,
        keyId,
        principals: read.principals,
        validAfter,
        validBefore,
        extensions,
        sourceAddresses: read.config.sourceAddresses,
        nonce: randomBytes(32),
      },
      ca,
    );
    try {
      await withTenant(tenantId, async (tx) => {
        await tx.sshCertificate.create({
          data: {
            id,
            tenantId,
            applicationId: input.applicationId,
            userId: input.userId,
            login: read.user.login,
            serial,
            keyId,
            principals: read.principals,
            validAfter,
            validBefore,
            publicKeyType: subject.type,
            publicKeyFingerprint: keyFingerprint,
            caKid: ca.kid,
            extensions,
            sourceAddresses: read.config.sourceAddresses,
          },
        });
        await recordEvent(tx, {
          actorUserId: input.userId,
          action: 'ssh.certificate_issued',
          targetType: 'SshCertificate',
          targetId: id,
          outcome: 'success',
          sourceIp: input.sourceIp,
          payload: {
            applicationId: input.applicationId,
            serial: serial.toString(),
            keyId,
            principals: read.principals,
            validAfter: validAfter.toISOString(),
            validBefore: validBefore.toISOString(),
            limitedByAccessEnd,
            keyType: subject.type,
            keyFingerprint,
            caKid: ca.kid,
            extensions,
            sourceAddresses: read.config.sourceAddresses,
          },
        });
      });
    } catch (cause) {
      // A serial already used in this tenant: 1 in 2^63, but unique all the same.
      if ((cause as { code?: unknown } | null)?.code === 'P2002' && attempt < 3) continue;
      throw cause;
    }
    return {
      id,
      serial,
      keyId,
      principals: read.principals,
      validAfter,
      validBefore,
      extensions,
      sourceAddresses: read.config.sourceAddresses,
      publicKeyType: subject.type,
      publicKeyFingerprint: keyFingerprint,
      caKid: ca.kid,
      limitedByAccessEnd,
      certificate: publicKeyLine(blob, keyId),
    };
  }
}

export interface SshCertificateSummary {
  id: string;
  applicationId: string;
  applicationName: string;
  userId: string | null;
  login: string;
  serial: bigint;
  keyId: string;
  principals: string[];
  validAfter: Date;
  validBefore: Date;
  publicKeyType: string;
  publicKeyFingerprint: string;
  createdAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
}

/** Certificates not yet expired, newest first, revoked ones included. */
export async function listUnexpiredSshCertificates(
  tx: TenantClient,
  where: { userId?: string; applicationId?: string },
  now: Date = new Date(),
): Promise<SshCertificateSummary[]> {
  const rows = await tx.sshCertificate.findMany({
    where: { ...where, validBefore: { gt: now } },
    orderBy: { createdAt: 'desc' },
    take: 200,
    include: { application: { select: { name: true } } },
  });
  return rows.map((row) => ({
    id: row.id,
    applicationId: row.applicationId,
    applicationName: row.application.name,
    userId: row.userId,
    login: row.login,
    serial: row.serial,
    keyId: row.keyId,
    principals: row.principals,
    validAfter: row.validAfter,
    validBefore: row.validBefore,
    publicKeyType: row.publicKeyType,
    publicKeyFingerprint: row.publicKeyFingerprint,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    revokedReason: row.revokedReason,
  }));
}

export type SshRevokeReason = 'revoked' | 'user_inactive' | 'access_ended' | 'login_deleted';

async function markRevoked(
  tx: TenantClient,
  row: { id: string; serial: bigint; keyId: string; applicationId: string; userId: string | null },
  reason: SshRevokeReason,
  actorUserId: string | null,
  sourceIp: string | null,
  now: Date,
): Promise<boolean> {
  const updated = await tx.sshCertificate.updateMany({
    where: { id: row.id, revokedAt: null },
    data: { revokedAt: now, revokedBy: actorUserId, revokedReason: reason },
  });
  if (updated.count === 0) return false;
  await recordEvent(tx, {
    actorUserId,
    action: 'ssh.certificate_revoked',
    targetType: 'SshCertificate',
    targetId: row.id,
    outcome: 'success',
    sourceIp,
    payload: { reason, serial: row.serial.toString(), keyId: row.keyId, applicationId: row.applicationId, userId: row.userId },
  });
  return true;
}

/**
 * Revokes one certificate. `userId`, when given, must be its holder: the
 * portal passes the signed-in person's. Revoking twice is not an error.
 */
export async function revokeSshCertificate(
  tx: TenantClient,
  input: { id: string; userId?: string; actorUserId: string; sourceIp: string | null; now?: Date },
): Promise<void> {
  const row = await tx.sshCertificate.findUnique({ where: { id: input.id } });
  if (!row || (input.userId !== undefined && row.userId !== input.userId)) {
    throw new SshCertificateError('not_found', 'Certificate not found.');
  }
  await markRevoked(tx, row, 'revoked', input.actorUserId, input.sourceIp, input.now ?? new Date());
}

/**
 * Revokes the live certificates whose holder lost the access: the login was
 * deleted or deactivated, or no assignment gives it the application any more
 * (an access grant ended, an assignment was removed). Returns how many.
 *
 * Run before every revoked-keys list and console list is read, so a server's
 * next fetch carries them.
 */
export async function revokeLapsedSshCertificates(
  tx: TenantClient,
  where: { userId?: string } = {},
  now: Date = new Date(),
): Promise<number> {
  const live = await tx.sshCertificate.findMany({
    where: { ...where, revokedAt: null, validBefore: { gt: now } },
    select: { id: true, serial: true, keyId: true, applicationId: true, userId: true },
  });
  let revoked = 0;
  const users = new Map<string, string | null>();
  const assigned = new Map<string, boolean>();
  for (const row of live) {
    let reason: SshRevokeReason | null = null;
    if (row.userId === null) reason = 'login_deleted';
    else {
      if (!users.has(row.userId)) {
        const user = await tx.user.findUnique({ where: { id: row.userId }, select: { status: true } });
        users.set(row.userId, user?.status ?? null);
      }
      const status = users.get(row.userId);
      if (status !== 'active') reason = status === null ? 'login_deleted' : 'user_inactive';
      else {
        const key = `${row.userId}/${row.applicationId}`;
        if (!assigned.has(key)) {
          const window = await accessWindow(tx, row.userId, row.applicationId);
          assigned.set(key, window.assigned && (window.endsAt === null || window.endsAt > now));
        }
        if (!assigned.get(key)) reason = 'access_ended';
      }
    }
    if (reason && (await markRevoked(tx, row, reason, null, null, now))) revoked += 1;
  }
  return revoked;
}

/**
 * The tenant's revoked keys as a binary KRL: every revoked certificate not
 * yet an hour past its end, under the CA that signed it. One list for every
 * SSH application, because every application's certificates are signed by
 * the same CA and a server trusting it must refuse all of them.
 */
export async function sshRevokedKeys(tx: TenantClient, now: Date = new Date()): Promise<Buffer> {
  await revokeLapsedSshCertificates(tx, {}, now);
  const rows = await tx.sshCertificate.findMany({
    where: { revokedAt: { not: null }, validBefore: { gt: new Date(now.getTime() - KRL_GRACE_MS) } },
    select: { serial: true, caKid: true },
  });
  const blobs = await sshCaBlobsByKid(tx, rows.map((r) => r.caKid));
  const byCa = new Map<string, bigint[]>();
  for (const row of rows) {
    if (!blobs.has(row.caKid)) continue;
    byCa.set(row.caKid, [...(byCa.get(row.caKid) ?? []), row.serial]);
  }
  return encodeKrl({
    version: BigInt(Math.floor(now.getTime() / 1000)),
    generatedAt: now,
    comment: 'syntra',
    revoked: [...byCa.entries()].map(([kid, serials]) => ({ caBlob: blobs.get(kid)!, serials })),
  });
}

