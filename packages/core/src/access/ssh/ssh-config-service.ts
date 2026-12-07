import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import type { TenantClient } from '@syntra/db';
import { currentTenant } from '../../tenant-context.js';
import type { SshExtension } from './openssh.js';

/** What a principal template may name. */
export const SSH_PRINCIPAL_PLACEHOLDERS = ['login', 'emailLocalPart', 'externalId', 'application'] as const;
export type SshPrincipalPlaceholder = (typeof SSH_PRINCIPAL_PLACEHOLDERS)[number];

export const SSH_MAX_LIFETIME_MINUTES = 24 * 60;
export const SSH_MIN_LIFETIME_MINUTES = 5;
export const SSH_DEFAULT_LIFETIME_MINUTES = 8 * 60;

/** A Linux login or role name: letters, digits, `.`, `_`, `-`, `@`, not starting with `-`. */
const PRINCIPAL = /^[A-Za-z0-9._@][A-Za-z0-9._@-]{0,127}$/;
const TEMPLATE_LITERAL = /^[A-Za-z0-9._@-]*$/;
const PLACEHOLDER = /\{([A-Za-z]+)\}/g;
const MAX_LIST = 16;
const MAX_SOURCE_ADDRESSES = 32;

/** The prefix on a server token, so a leaked one is recognisable. */
export const SSH_SERVER_TOKEN_PREFIX = 'syntra_ssh_';

export interface SshConfigInput {
  principalTemplates: string[];
  fixedPrincipals: string[];
  maxLifetimeMinutes: number;
  permitPty: boolean;
  permitPortForwarding: boolean;
  permitAgentForwarding: boolean;
  permitX11Forwarding: boolean;
  sourceAddresses: string[];
  requireFreshFactor: boolean;
}

export interface SshConfigView extends SshConfigInput {
  applicationId: string;
  serverTokenCreatedAt: Date | null;
}

export const DEFAULT_SSH_CONFIG: SshConfigInput = {
  // Scoped to the application: every SSH application signs with the tenant's
  // one CA, and a server accepts any certificate naming a principal it
  // lists. `{login}` alone would let one application's certificates into
  // another's servers.
  principalTemplates: ['{login}@{application}'],
  fixedPrincipals: [],
  maxLifetimeMinutes: SSH_DEFAULT_LIFETIME_MINUTES,
  permitPty: true,
  permitPortForwarding: false,
  permitAgentForwarding: false,
  permitX11Forwarding: false,
  sourceAddresses: [],
  requireFreshFactor: false,
};

export class SshConfigError extends Error {
  constructor(
    readonly field: keyof SshConfigInput,
    message: string,
  ) {
    super(message);
    this.name = 'SshConfigError';
  }
}

/** Throws SshConfigError naming the first problem. Returns the input with addresses in canonical form. */
export function validateSshConfig(input: SshConfigInput): SshConfigInput {
  if (input.principalTemplates.length + input.fixedPrincipals.length === 0) {
    throw new SshConfigError('principalTemplates', 'Add at least one principal.');
  }
  if (input.principalTemplates.length > MAX_LIST) throw new SshConfigError('principalTemplates', `At most ${MAX_LIST} templates.`);
  for (const template of input.principalTemplates) {
    const names = [...template.matchAll(PLACEHOLDER)].map((m) => m[1]!);
    if (names.length === 0) throw new SshConfigError('principalTemplates', `"${template}" has no placeholder. Put it in Fixed principals.`);
    if (names.every((name) => name === 'application')) {
      throw new SshConfigError('principalTemplates', `"${template}" names no person field. Put it in Fixed principals.`);
    }
    const unknown = names.find((name) => !(SSH_PRINCIPAL_PLACEHOLDERS as readonly string[]).includes(name));
    if (unknown) throw new SshConfigError('principalTemplates', `"{${unknown}}" is not a placeholder. Use {login}, {emailLocalPart}, {externalId} or {application}.`);
    if (!TEMPLATE_LITERAL.test(template.replace(PLACEHOLDER, '')) || template.startsWith('-') || template.length > 128) {
      throw new SshConfigError('principalTemplates', `"${template}" may hold only letters, digits, ".", "_", "-" and "@".`);
    }
  }
  if (input.fixedPrincipals.length > MAX_LIST) throw new SshConfigError('fixedPrincipals', `At most ${MAX_LIST} principals.`);
  for (const principal of input.fixedPrincipals) {
    if (!PRINCIPAL.test(principal)) {
      throw new SshConfigError('fixedPrincipals', `"${principal}" is not a valid principal: letters, digits, ".", "_", "-" and "@", up to 128.`);
    }
  }
  if (
    !Number.isInteger(input.maxLifetimeMinutes) ||
    input.maxLifetimeMinutes < SSH_MIN_LIFETIME_MINUTES ||
    input.maxLifetimeMinutes > SSH_MAX_LIFETIME_MINUTES
  ) {
    throw new SshConfigError('maxLifetimeMinutes', `Between ${SSH_MIN_LIFETIME_MINUTES} minutes and 24 hours.`);
  }
  if (input.sourceAddresses.length > MAX_SOURCE_ADDRESSES) {
    throw new SshConfigError('sourceAddresses', `At most ${MAX_SOURCE_ADDRESSES} addresses.`);
  }
  const sourceAddresses = input.sourceAddresses.map((entry) => {
    const value = entry.trim();
    try {
      if (value.includes('/')) {
        const [address, bits] = ipaddr.parseCIDR(value);
        return `${address.toString()}/${bits}`;
      }
      return ipaddr.parse(value).toString();
    } catch {
      throw new SshConfigError('sourceAddresses', `"${value}" is not an address or CIDR block.`);
    }
  });
  return {
    ...input,
    principalTemplates: [...new Set(input.principalTemplates)],
    fixedPrincipals: [...new Set(input.fixedPrincipals)],
    sourceAddresses: [...new Set(sourceAddresses)],
  };
}

/**
 * The principals one person's certificate carries: each template filled from
 * the person, then the fixed ones. A template whose placeholder is empty for
 * this person, or whose result is not a valid principal, is left out.
 */
export function principalsFor(
  config: Pick<SshConfigInput, 'principalTemplates' | 'fixedPrincipals'>,
  person: { login: string; email: string; externalId: string | null; application: string },
): string[] {
  const values: Record<SshPrincipalPlaceholder, string> = {
    application: person.application,
    login: person.login,
    emailLocalPart: person.email.includes('@') ? person.email.slice(0, person.email.lastIndexOf('@')) : '',
    externalId: person.externalId ?? '',
  };
  const out: string[] = [];
  for (const template of config.principalTemplates) {
    let empty = false;
    const filled = template.replace(PLACEHOLDER, (_, name: string) => {
      const value = values[name as SshPrincipalPlaceholder] ?? '';
      if (value === '') empty = true;
      return value;
    });
    if (!empty && PRINCIPAL.test(filled)) out.push(filled);
  }
  out.push(...config.fixedPrincipals);
  return [...new Set(out)];
}

/** The extensions a certificate for this application carries. */
export function extensionsFor(config: Pick<SshConfigInput, 'permitPty' | 'permitPortForwarding' | 'permitAgentForwarding' | 'permitX11Forwarding'>): SshExtension[] {
  const out: SshExtension[] = [];
  if (config.permitPty) out.push('permit-pty');
  if (config.permitPortForwarding) out.push('permit-port-forwarding');
  if (config.permitAgentForwarding) out.push('permit-agent-forwarding');
  if (config.permitX11Forwarding) out.push('permit-X11-forwarding');
  return out;
}

const VIEW_SELECT = {
  applicationId: true,
  principalTemplates: true,
  fixedPrincipals: true,
  maxLifetimeMinutes: true,
  permitPty: true,
  permitPortForwarding: true,
  permitAgentForwarding: true,
  permitX11Forwarding: true,
  sourceAddresses: true,
  requireFreshFactor: true,
  serverTokenCreatedAt: true,
} as const;

export async function findSshConfig(tx: TenantClient, applicationId: string): Promise<SshConfigView | null> {
  return tx.sshConfig.findUnique({ where: { applicationId }, select: VIEW_SELECT });
}

export async function upsertSshConfig(tx: TenantClient, applicationId: string, input: SshConfigInput): Promise<SshConfigView> {
  const data = validateSshConfig(input);
  const tenantId = await currentTenant(tx);
  return tx.sshConfig.upsert({
    where: { applicationId },
    create: { tenantId, applicationId, ...data },
    update: data,
    select: VIEW_SELECT,
  });
}

const hashToken = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

/**
 * Makes a new server token for one SSH application and returns it once. The
 * previous token stops working. Servers send it to fetch the revoked keys
 * and CA keys of this application, and nothing else.
 */
export async function rotateSshServerToken(tx: TenantClient, applicationId: string, now: Date = new Date()): Promise<string> {
  const token = `${SSH_SERVER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  await tx.sshConfig.update({
    where: { applicationId },
    data: { serverTokenHash: hashToken(token), serverTokenCreatedAt: now },
  });
  return token;
}

/** Whether `token` is this application's server token. Constant time. */
export async function verifySshServerToken(tx: TenantClient, applicationId: string, token: string): Promise<boolean> {
  const row = await tx.sshConfig.findUnique({ where: { applicationId }, select: { serverTokenHash: true } });
  const expected = Buffer.from(row?.serverTokenHash ?? '0'.repeat(64), 'utf8');
  const presented = Buffer.from(hashToken(token), 'utf8');
  return row?.serverTokenHash != null && timingSafeEqual(expected, presented);
}
