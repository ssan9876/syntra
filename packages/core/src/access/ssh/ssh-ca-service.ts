import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { withTenant, type TenantClient } from '@syntra/db';
import { recordEvent } from '../../audit/audit-service.js';
import { currentTenant } from '../../tenant-context.js';
import { getSecret, putSecret } from '../../vault/vault-service.js';
import type { MasterKeyProvider } from '../../vault/master-key.js';
import { ed25519Blob, fingerprint, publicKeyLine } from './openssh.js';

/**
 * The tenant's SSH user certificate authority.
 *
 * A `SigningKey` row of kind 'ssh', like the OIDC and SAML keys: the row holds
 * the public key and the name of a vault secret, and the vault holds the
 * PKCS#8 private key sealed under the master key provider (local, Vault
 * Transit or AWS KMS). Backups carry it sealed, as they carry every secret;
 * no route, export or log line returns it.
 *
 * `kid` is the CA's OpenSSH fingerprint (`SHA256:...`), the name sshd logs it
 * under. The OIDC generation trigger on `SigningKey` ignores this kind.
 */
export const SSH_CA_KIND = 'ssh';

/** SSH CA keys do not expire. Ten years marks the row for the credential inventory. */
const CA_LIFETIME_MS = 10 * 365 * 24 * 60 * 60 * 1000;
export const SSH_CA_DEFAULT_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;
/** A certificate lives at most 24 hours, so a shorter overlap would strand live ones. */
export const SSH_CA_MIN_OVERLAP_MS = 24 * 60 * 60 * 1000;
export const SSH_CA_MAX_OVERLAP_MS = 30 * 24 * 60 * 60 * 1000;

export interface SshCaKey {
  kid: string;
  status: 'active' | 'outgoing';
  /** The CA public key's wire blob. */
  publicBlob: Buffer;
  /** `ssh-ed25519 AAAA... syntra-<tenant>`, the line for `TrustedUserCAKeys`. */
  publicKeyLine: string;
  createdAt: Date;
  /** For an outgoing key, the end of its overlap. */
  notAfter: Date;
}

export interface ActiveSshCa extends SshCaKey {
  status: 'active';
  privateKey: KeyObject;
}

const secretNameFor = (kid: string) => `signing:ssh:${kid}`;

function blobFromJwk(jwk: unknown): Buffer {
  return ed25519Blob(createPublicKey({ key: jwk as never, format: 'jwk' }));
}

function toKey(
  row: { kid: string; status: string; publicJwk: unknown; createdAt: Date; notAfter: Date },
  comment: string,
): SshCaKey {
  const publicBlob = blobFromJwk(row.publicJwk);
  return {
    kid: row.kid,
    status: row.status === 'active' ? 'active' : 'outgoing',
    publicBlob,
    publicKeyLine: publicKeyLine(publicBlob, comment),
    createdAt: row.createdAt,
    notAfter: row.notAfter,
  };
}

async function caComment(tx: TenantClient): Promise<string> {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: await currentTenant(tx) }, select: { slug: true } });
  return `syntra-${tenant.slug}-ssh-user-ca`;
}

function generate(): { kid: string; publicJwk: Record<string, string>; privateKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  return {
    kid: fingerprint(ed25519Blob(publicKey)),
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x! },
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

async function insertActive(
  tx: TenantClient,
  tenantId: string,
  provider: MasterKeyProvider,
  generated: ReturnType<typeof generate>,
  now: Date,
): Promise<void> {
  const secretName = secretNameFor(generated.kid);
  await putSecret(tx, provider, secretName, generated.privateKeyPem);
  await tx.signingKey.create({
    data: {
      tenantId,
      kind: SSH_CA_KIND,
      kid: generated.kid,
      alg: 'Ed25519',
      publicJwk: generated.publicJwk,
      certificate: null,
      secretName,
      status: 'active',
      notBefore: now,
      notAfter: new Date(now.getTime() + CA_LIFETIME_MS),
    },
  });
}

/** The active CA with its private key, or null if the tenant has none yet. */
export async function loadSshCa(tenantId: string, provider: MasterKeyProvider): Promise<ActiveSshCa | null> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.signingKey.findFirst({ where: { kind: SSH_CA_KIND, status: 'active' } });
    if (!row) return null;
    const pem = await getSecret(tx, provider, row.secretName);
    if (!pem) throw new Error(`ssh ca ${row.kid} names vault secret ${row.secretName}, which does not exist`);
    return { ...toKey(row, await caComment(tx)), status: 'active' as const, privateKey: createPrivateKey(pem) };
  });
}

/**
 * The active CA, made on first use. Two first issues at once race on
 * `signing_key_one_active`; the loser reads the winner's key.
 */
export async function ensureSshCa(
  tenantId: string,
  provider: MasterKeyProvider,
  opts: { now?: Date } = {},
): Promise<ActiveSshCa> {
  const existing = await loadSshCa(tenantId, provider);
  if (existing) return existing;
  const now = opts.now ?? new Date();
  const generated = generate();
  try {
    await withTenant(tenantId, async (tx) => {
      await insertActive(tx, tenantId, provider, generated, now);
      await recordEvent(tx, {
        actorUserId: null,
        action: 'ssh_ca.created',
        targetType: 'SigningKey',
        targetId: null,
        outcome: 'success',
        sourceIp: null,
        payload: { kid: generated.kid },
      });
    });
  } catch (cause) {
    if ((cause as { code?: unknown } | null)?.code !== 'P2002') throw cause;
  }
  const active = await loadSshCa(tenantId, provider);
  if (!active) throw new Error('could not establish an ssh ca');
  return active;
}

/**
 * The CA keys servers should trust now: the active one, and an outgoing one
 * until its overlap ends. Public halves only.
 */
export async function listSshCaKeys(tx: TenantClient, now: Date = new Date()): Promise<SshCaKey[]> {
  const rows = await tx.signingKey.findMany({
    where: {
      kind: SSH_CA_KIND,
      OR: [{ status: 'active' }, { status: 'outgoing', notAfter: { gt: now } }],
    },
    orderBy: { createdAt: 'desc' },
  });
  const comment = await caComment(tx);
  return rows
    .map((row) => toKey(row, comment))
    .sort((a, b) => (a.status === b.status ? 0 : a.status === 'active' ? -1 : 1));
}

/** Every CA public key by kid, retired ones included: a revoked-keys list names the CA that signed. */
export async function sshCaBlobsByKid(tx: TenantClient, kids: readonly string[]): Promise<Map<string, Buffer>> {
  if (kids.length === 0) return new Map();
  const rows = await tx.signingKey.findMany({
    where: { kind: SSH_CA_KIND, kid: { in: [...new Set(kids)] } },
    select: { kid: true, publicJwk: true },
  });
  return new Map(rows.map((row) => [row.kid, blobFromJwk(row.publicJwk)]));
}

/** The lines for `sshd_config`, with the file paths the guide uses. */
export function sshdConfigLines(): string[] {
  return [
    'TrustedUserCAKeys /etc/ssh/syntra_user_ca.pub',
    'RevokedKeys /etc/ssh/syntra_revoked_keys',
    'AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u',
  ];
}

/**
 * Starts signing with a new CA. The old one stays trusted for `overlapMs`
 * (1 to 30 days), so certificates it signed keep working while servers fetch
 * the new key. Audited as `ssh_ca.rotated` with the actor.
 */
export async function rotateSshCa(
  tenantId: string,
  provider: MasterKeyProvider,
  opts: { overlapMs?: number; actorUserId: string | null; sourceIp: string | null; now?: Date },
): Promise<{ incoming: SshCaKey; outgoing: SshCaKey | null }> {
  const now = opts.now ?? new Date();
  const overlapMs = opts.overlapMs ?? SSH_CA_DEFAULT_OVERLAP_MS;
  if (overlapMs < SSH_CA_MIN_OVERLAP_MS || overlapMs > SSH_CA_MAX_OVERLAP_MS) {
    throw new RangeError('overlap must be between 1 and 30 days');
  }
  const generated = generate();
  const outgoingKid = await withTenant(tenantId, async (tx) => {
    // Overlaps that have run out leave the trusted set now.
    await tx.signingKey.updateMany({
      where: { kind: SSH_CA_KIND, status: 'outgoing', notAfter: { lte: now } },
      data: { status: 'retired', retiredAt: now },
    });
    const previous = await tx.signingKey.findFirst({ where: { kind: SSH_CA_KIND, status: 'active' } });
    if (previous) {
      await tx.signingKey.update({
        where: { id: previous.id },
        data: { status: 'outgoing', notAfter: new Date(now.getTime() + overlapMs) },
      });
    }
    await insertActive(tx, tenantId, provider, generated, now);
    await recordEvent(tx, {
      actorUserId: opts.actorUserId,
      action: 'ssh_ca.rotated',
      targetType: 'SigningKey',
      targetId: null,
      outcome: 'success',
      sourceIp: opts.sourceIp,
      payload: {
        kid: generated.kid,
        outgoingKid: previous?.kid ?? null,
        overlapEndsAt: previous ? new Date(now.getTime() + overlapMs).toISOString() : null,
      },
    });
    return previous?.kid ?? null;
  });
  const keys = await withTenant(tenantId, (tx) => listSshCaKeys(tx, now));
  const incoming = keys.find((k) => k.kid === generated.kid);
  if (!incoming) throw new Error('rotation left no active ssh ca');
  return { incoming, outgoing: keys.find((k) => k.kid === outgoingKid) ?? null };
}
