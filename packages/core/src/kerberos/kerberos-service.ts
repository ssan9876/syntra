import { withTenant, type TenantClient } from '@syntra/db';
import { caseInsensitiveEquals } from '../list.js';
import { currentTenant } from '../tenant-context.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { deleteSecret, getSecret, putSecret } from '../vault/vault-service.js';

/**
 * Windows sign-in (Kerberos through SPNEGO) for a tenant: its settings, the
 * sealed service keys, the replay cache, and how a ticket's client principal
 * becomes a Syntra account.
 *
 * Ticket validation itself is `@syntra/protocols`' `acceptNegotiate`; this
 * file holds only what needs the database. Nothing here creates an account,
 * and nothing here grants a session: a resolved account still goes through
 * `authorize()`.
 */

export type KerberosMatchBy = 'samAccountName' | 'userPrincipalName';
export const KERBEROS_MATCH_BY: KerberosMatchBy[] = ['samAccountName', 'userPrincipalName'];

/** The directory attribute each mode expects the source to map to `login`. */
const LOGIN_ATTRIBUTE: Record<KerberosMatchBy, string> = {
  samAccountName: 'samaccountname',
  userPrincipalName: 'userprincipalname',
};

/** Most service keys kept from one keytab. Rotation needs two or three. */
export const MAX_KERBEROS_KEYS = 16;

export interface KerberosKeySummary {
  principal: string;
  realm: string;
  kvno: number;
  etype: number;
}

export interface KerberosServiceKey extends KerberosKeySummary {
  key: Buffer;
}

export interface KerberosSettings {
  enabled: boolean;
  realm: string;
  servicePrincipal: string;
  directorySourceId: string | null;
  matchBy: KerberosMatchBy;
  /** What the stored keytab holds. Never the keys. */
  keys: KerberosKeySummary[];
  keytabUploadedAt: Date | null;
  updatedAt: Date;
}

export interface KerberosSettingsInput {
  enabled: boolean;
  realm: string;
  servicePrincipal: string;
  directorySourceId: string | null;
  matchBy: KerberosMatchBy;
}

/** Settings that could never sign anybody in. The route answers 400 with the message. */
export class KerberosConfigError extends Error {
  constructor(
    message: string,
    readonly field: keyof KerberosSettingsInput | 'keytab' | null = null,
  ) {
    super(message);
    this.name = 'KerberosConfigError';
  }
}

const REALM = /^[A-Z0-9]([A-Z0-9-]*[A-Z0-9])?(\.[A-Z0-9]([A-Z0-9-]*[A-Z0-9])?)*$/;
const SPN = /^[A-Za-z][A-Za-z0-9-]*\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

const secretName = (tenantId: string) => `kerberos:${tenantId}:keytab`;

function summaries(value: unknown): KerberosKeySummary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const e = entry as Record<string, unknown>;
    return typeof e.principal === 'string' &&
      typeof e.realm === 'string' &&
      typeof e.kvno === 'number' &&
      typeof e.etype === 'number'
      ? [{ principal: e.principal, realm: e.realm, kvno: e.kvno, etype: e.etype }]
      : [];
  });
}

type ConfigRow = {
  enabled: boolean;
  realm: string;
  servicePrincipal: string;
  directorySourceId: string | null;
  matchBy: string;
  keytabSecretName: string | null;
  keytabKeys: unknown;
  keytabUploadedAt: Date | null;
  updatedAt: Date;
};

function toSettings(row: ConfigRow): KerberosSettings {
  return {
    enabled: row.enabled,
    realm: row.realm,
    servicePrincipal: row.servicePrincipal,
    directorySourceId: row.directorySourceId,
    matchBy: row.matchBy === 'userPrincipalName' ? 'userPrincipalName' : 'samAccountName',
    keys: row.keytabSecretName ? summaries(row.keytabKeys) : [],
    keytabUploadedAt: row.keytabUploadedAt,
    updatedAt: row.updatedAt,
  };
}

export async function getKerberosSettings(tx: TenantClient): Promise<KerberosSettings | null> {
  const row = await tx.kerberosConfig.findFirst();
  return row ? toSettings(row) : null;
}

/** Whether a key in the list serves the configured principal. */
export function keyServes(key: KerberosKeySummary, settings: Pick<KerberosSettings, 'realm' | 'servicePrincipal'>): boolean {
  return key.realm === settings.realm && key.principal.toLowerCase() === settings.servicePrincipal.toLowerCase();
}

/**
 * Why a directory source cannot back Windows sign-in in this mode, or null.
 *
 * The source must be an LDAP source whose `login` mapping reads the attribute
 * the mode matches on. Matching `jdoe@CORP` against logins that came from
 * `mail` would sign the ticket in as whoever happens to have that address.
 */
async function sourceProblem(
  tx: TenantClient,
  sourceId: string | null,
  matchBy: KerberosMatchBy,
): Promise<string | null> {
  if (!sourceId) return 'Choose the directory source the accounts come from.';
  const source = await tx.directorySource.findUnique({ where: { id: sourceId } });
  if (!source) return 'Directory source not found.';
  if (source.type !== 'ldap') return `Directory source "${source.name}" is not an LDAP directory.`;
  const mapping = await tx.attributeMapping.findFirst({
    where: { sourceId, objectType: 'user', targetField: 'login' },
  });
  if (!mapping || mapping.sourceAttribute.toLowerCase() !== LOGIN_ATTRIBUTE[matchBy]) {
    const wanted = matchBy === 'samAccountName' ? 'sAMAccountName' : 'userPrincipalName';
    return `Directory source "${source.name}" does not map ${wanted} to Login.`;
  }
  return null;
}

export async function saveKerberosSettings(
  tx: TenantClient,
  input: KerberosSettingsInput,
): Promise<KerberosSettings> {
  const realm = input.realm.trim().toUpperCase();
  const servicePrincipal = input.servicePrincipal.trim();
  if (!REALM.test(realm) || realm.length > 255) {
    throw new KerberosConfigError('Realm must look like CORP.EXAMPLE.COM.', 'realm');
  }
  if (!SPN.test(servicePrincipal) || servicePrincipal.length > 255) {
    throw new KerberosConfigError('Service principal must look like HTTP/sso.corp.example.com, without the realm.', 'servicePrincipal');
  }
  if (!KERBEROS_MATCH_BY.includes(input.matchBy)) {
    throw new KerberosConfigError('Unknown matching mode.', 'matchBy');
  }

  const existing = await tx.kerberosConfig.findFirst();
  if (input.enabled) {
    const problem = await sourceProblem(tx, input.directorySourceId, input.matchBy);
    if (problem) throw new KerberosConfigError(problem, 'directorySourceId');
    const keys = existing?.keytabSecretName ? summaries(existing.keytabKeys) : [];
    if (!keys.some((k) => keyServes(k, { realm, servicePrincipal }))) {
      throw new KerberosConfigError(`No keytab key for ${servicePrincipal}@${realm}. Upload a keytab first.`, 'keytab');
    }
  } else if (input.directorySourceId) {
    const source = await tx.directorySource.findUnique({ where: { id: input.directorySourceId } });
    if (!source) throw new KerberosConfigError('Directory source not found.', 'directorySourceId');
  }

  const tenantId = await currentTenant(tx);
  const data = {
    enabled: input.enabled,
    realm,
    servicePrincipal,
    directorySourceId: input.directorySourceId,
    matchBy: input.matchBy,
  };
  const row = await tx.kerberosConfig.upsert({
    where: { tenantId },
    create: { tenantId, ...data },
    update: data,
  });
  return toSettings(row);
}

/**
 * Seals the service keys and records what they are. Replaces any keytab
 * stored before: a rotated keytab carries the old version and the new one,
 * which is how two key versions are accepted during a change.
 */
export async function storeKerberosKeys(
  tx: TenantClient,
  provider: MasterKeyProvider,
  keys: KerberosServiceKey[],
): Promise<KerberosSettings> {
  if (keys.length === 0) {
    throw new KerberosConfigError('Keytab holds no AES keys. Create it with ktpass /crypto AES256-SHA1.', 'keytab');
  }
  if (keys.length > MAX_KERBEROS_KEYS) {
    throw new KerberosConfigError(`Keytab holds more than ${MAX_KERBEROS_KEYS} AES keys. Export only this service's keys.`, 'keytab');
  }
  const existing = await tx.kerberosConfig.findFirst();
  if (!existing) {
    throw new KerberosConfigError('Save the realm and service principal before uploading a keytab.', 'keytab');
  }
  const tenantId = await currentTenant(tx);
  const name = secretName(tenantId);
  await putSecret(
    tx,
    provider,
    name,
    JSON.stringify(keys.map((k) => ({ principal: k.principal, realm: k.realm, kvno: k.kvno, etype: k.etype, key: k.key.toString('base64') }))),
  );
  const summary = keys.map(({ principal, realm, kvno, etype }) => ({ principal, realm, kvno, etype }));
  const row = await tx.kerberosConfig.update({
    where: { tenantId },
    data: { keytabSecretName: name, keytabKeys: summary, keytabUploadedAt: new Date() },
  });
  return toSettings(row);
}

/** Removes the stored keys and turns Windows sign-in off. */
export async function removeKerberosKeys(tx: TenantClient): Promise<KerberosSettings | null> {
  const existing = await tx.kerberosConfig.findFirst();
  if (!existing) return null;
  if (existing.keytabSecretName) await deleteSecret(tx, existing.keytabSecretName);
  const row = await tx.kerberosConfig.update({
    where: { id: existing.id },
    data: { enabled: false, keytabSecretName: null, keytabKeys: [], keytabUploadedAt: null },
  });
  return toSettings(row);
}

/** The settings and unsealed keys for a sign-in, or null when Windows sign-in is off. */
export async function loadKerberosForSignIn(
  tenantId: string,
  provider: MasterKeyProvider,
): Promise<{ settings: KerberosSettings; keys: KerberosServiceKey[] } | null> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.kerberosConfig.findFirst();
    if (!row || !row.enabled || !row.keytabSecretName) return null;
    const sealed = await getSecret(tx, provider, row.keytabSecretName);
    if (sealed === null) return null;
    const keys = (JSON.parse(sealed) as Array<KerberosKeySummary & { key: string }>).map((k) => ({
      principal: k.principal,
      realm: k.realm,
      kvno: k.kvno,
      etype: k.etype,
      key: Buffer.from(k.key, 'base64'),
    }));
    return { settings: toSettings(row), keys };
  });
}

/** Whether Windows sign-in is on for the tenant. Cheap; reads no secret. */
export async function kerberosEnabled(tx: TenantClient): Promise<boolean> {
  const row = await tx.kerberosConfig.findFirst({ select: { enabled: true, keytabSecretName: true } });
  return Boolean(row?.enabled && row.keytabSecretName);
}

/**
 * Records an accepted authenticator. False if it was recorded before.
 *
 * `skipDuplicates` turns the unique violation into a count of zero, so a
 * replay is an answer rather than an aborted transaction. Expired rows are
 * cleared on the way, a bounded batch at a time.
 */
export async function rememberKerberosAuthenticator(
  tenantId: string,
  digest: string,
  expiresAt: Date,
  now: Date = new Date(),
): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const stale = await tx.kerberosReplay.findMany({
      where: { expiresAt: { lt: now } },
      select: { id: true },
      take: 100,
    });
    if (stale.length > 0) {
      await tx.kerberosReplay.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
    }
    const { count } = await tx.kerberosReplay.createMany({
      data: [{ tenantId, digest, expiresAt }],
      skipDuplicates: true,
    });
    return count === 1;
  });
}

export type KerberosMappingRefusal =
  | 'unsupported_name'
  | 'wrong_realm'
  | 'source_unusable'
  | 'no_match'
  | 'ambiguous'
  | 'local_account'
  | 'other_source'
  | 'inactive';

export type KerberosMapping =
  | { ok: true; userId: string; login: string }
  | { ok: false; reason: KerberosMappingRefusal; detail: string };

/**
 * The one active account a ticket's client principal names, or why there is
 * none.
 *
 * The principal must be a single plain name in the configured realm, and it
 * must match exactly one account, which must have come from the configured
 * directory source and be active. Anything else is a refusal: no account is
 * created, a local account with the same login is not taken over, and a
 * principal that two accounts could answer to signs in as neither.
 */
export async function resolveKerberosPrincipal(
  tx: TenantClient,
  settings: Pick<KerberosSettings, 'realm' | 'directorySourceId' | 'matchBy'>,
  client: { name: string[]; realm: string },
): Promise<KerberosMapping> {
  const principal = `${client.name.join('/')}@${client.realm}`;
  if (client.realm !== settings.realm) {
    return { ok: false, reason: 'wrong_realm', detail: `Principal ${principal} is not in realm ${settings.realm}.` };
  }
  const [name] = client.name;
  if (client.name.length !== 1 || !name || name.endsWith('$') || name.length > 256) {
    return { ok: false, reason: 'unsupported_name', detail: `Principal ${principal} is not a user name.` };
  }
  let candidate: string;
  if (settings.matchBy === 'samAccountName') {
    if (name.includes('@')) {
      return { ok: false, reason: 'unsupported_name', detail: `Principal ${principal} is an enterprise name; matching is by sAMAccountName.` };
    }
    candidate = name;
  } else {
    candidate = name.includes('@') ? name : `${name}@${client.realm}`;
  }

  const problem = await sourceProblem(tx, settings.directorySourceId, settings.matchBy);
  if (problem) return { ok: false, reason: 'source_unusable', detail: problem };

  const users = await tx.user.findMany({
    where: { login: caseInsensitiveEquals(candidate) },
    select: { id: true, login: true, status: true, sourceId: true },
    take: 3,
  });
  if (users.length === 0) {
    return { ok: false, reason: 'no_match', detail: `No account with login ${candidate}.` };
  }
  if (users.length > 1) {
    return { ok: false, reason: 'ambiguous', detail: `${users.length} accounts match login ${candidate}.` };
  }
  const user = users[0]!;
  if (user.sourceId === null) {
    return { ok: false, reason: 'local_account', detail: `Account ${user.login} is not from a directory source.` };
  }
  if (user.sourceId !== settings.directorySourceId) {
    return { ok: false, reason: 'other_source', detail: `Account ${user.login} is from another directory source.` };
  }
  if (user.status !== 'active') {
    return { ok: false, reason: 'inactive', detail: `Account ${user.login} is not active.` };
  }
  return { ok: true, userId: user.id, login: user.login };
}
