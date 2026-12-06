import type { AuthorizeRequest, AuthorizeResult, DenyReason, LdapDirectorySnapshot } from '@syntra/core';
import { ResultCode, type DirectoryEntry, type LdapBackend, type LdapLog } from '@syntra/protocols/ldap';
import type { RateLimitCounter } from '../plugins/rate-limit-store.js';
import type { LdapAppRouter } from './app-router.js';
import { buildDirectoryEntries } from './directory-entries.js';

/** Who a connection is bound as. */
export interface LdapIdentity {
  tenantId: string;
  applicationId: string;
  userId: string;
  accountKind: 'person' | 'service';
  baseDn: string;
  /** The app password bound with; null for the primary password. */
  appPasswordId: string | null;
}

export interface LdapBackendDeps {
  router: LdapAppRouter;
  authorize: (tenantId: string, request: AuthorizeRequest) => Promise<AuthorizeResult>;
  loadSnapshot: (tenantId: string, applicationId: string) => Promise<LdapDirectorySnapshot | null>;
  /**
   * The credential the connection bound with still works: the app password
   * live and its login and application active, or for a primary-password
   * bind the login and application active. One indexed read.
   */
  credentialLive: (identity: LdapIdentity) => Promise<boolean>;
  /** For log lines only: the login's id and person, when it exists. */
  lookupUser: (tenantId: string, login: string, kind: 'person' | 'service') => Promise<{ id: string; personId: string | null } | null>;
  /** Null switches rate limiting off, for tests. */
  rateLimit: RateLimitCounter | null;
  /** Bind attempts per minute: per tenant and address, and per tenant. */
  limits: { perAddress: number; perTenant: number };
  log: LdapLog;
  /** How long a directory snapshot is reused. */
  snapshotTtlMs?: number;
}

interface Snapshot {
  entries: DirectoryEntry[];
  people: Set<string>;
}

const INVALID = { ok: false as const, code: ResultCode.invalidCredentials, message: 'Invalid credentials.' };

/** Plain words for the log line, never sent to the client. */
const CAUSE: Record<DenyReason, string> = {
  invalid_credentials: 'wrong password or unknown login',
  app_password_expired: 'app password expired',
  throttled: 'too many failed binds for this login or address',
  user_inactive: 'login is deactivated',
  account_locked: 'login is locked out',
  factor_locked: 'second-factor verification is locked, primary password refused',
  attempt_exhausted: 'second factor invalid',
  not_assigned: 'person is not assigned to the application',
  password_expired: 'primary password has expired',
  policy_denied: 'sign-in policy refused it',
  factor_impossible_for_token: 'sign-in policy requires a second factor',
  factor_not_enrolled: 'sign-in policy requires a second factor',
  factor_invalid: 'second factor invalid',
  factor_used_for_enrolment: 'second factor invalid',
  attempt_invalid: 'attempt invalid',
};

/**
 * The listener's view of Syntra: bind through `authorize()`, search over the
 * bound application's people and groups.
 */
export function createLdapBackend(deps: LdapBackendDeps): LdapBackend<LdapIdentity> {
  const ttl = deps.snapshotTtlMs ?? 10_000;
  const snapshots = new Map<string, { at: number; value: Promise<Snapshot> }>();

  /** The application's tree and who is in it, reused for `snapshotTtlMs`. */
  const snapshot = (identity: LdapIdentity): Promise<Snapshot> => {
    const key = `${identity.tenantId}|${identity.applicationId}`;
    const cached = snapshots.get(key);
    if (cached && Date.now() - cached.at < ttl) return cached.value;
    const value = deps.loadSnapshot(identity.tenantId, identity.applicationId).then((loaded) => ({
      entries: loaded ? buildDirectoryEntries(loaded) : [],
      people: new Set(loaded?.people.map((p) => p.userId) ?? []),
    }));
    snapshots.set(key, { at: Date.now(), value });
    value.catch(() => snapshots.delete(key));
    return value;
  };

  const overLimit = async (key: string, max: number): Promise<boolean> => {
    if (!deps.rateLimit) return false;
    const { hits } = await deps.rateLimit.hit(`ldap-bind|${key}`, 60_000, null);
    return hits > max;
  };

  return {
    async bind(conn, name, password) {
      const address = conn.remoteAddress ?? 'unknown';
      const target = await deps.router.bindTarget(name);
      if (!target) {
        if (await overLimit(`unrouted|${address}`, deps.limits.perAddress)) {
          return { ok: false, code: ResultCode.busy, message: 'Too many bind attempts. Try again in a minute.' };
        }
        deps.log('warn', { remoteAddress: address, connectionId: conn.id }, 'ldap bind failed: DN names no LDAP application');
        return INVALID;
      }
      const { route } = target;
      const fields = { tenantId: route.tenantId, applicationId: route.applicationId, remoteAddress: address, connectionId: conn.id };
      if (
        (await overLimit(`${route.tenantId}|${address}`, deps.limits.perAddress)) ||
        (await overLimit(route.tenantId, deps.limits.perTenant))
      ) {
        deps.log('warn', fields, 'ldap bind failed: rate limit reached');
        return { ok: false, code: ResultCode.busy, message: 'Too many bind attempts. Try again in a minute.' };
      }

      const result = await deps.authorize(route.tenantId, {
        kind: 'ldap_bind',
        login: target.login,
        password,
        applicationId: route.applicationId,
        accountKind: target.accountKind,
        sourceIp: conn.remoteAddress,
      });
      if (result.status !== 'allow') {
        const reason: DenyReason = result.status === 'deny' ? result.reason : 'factor_impossible_for_token';
        if (reason === 'throttled') {
          deps.log('info', fields, `ldap bind failed: ${CAUSE.throttled}`);
          return { ok: false, code: ResultCode.busy, message: 'Too many failed binds. Try again later.' };
        }
        const user = await deps.lookupUser(route.tenantId, target.login, target.accountKind).catch(() => null);
        deps.log('info', { ...fields, userId: user?.id ?? null, personId: user?.personId ?? null, reason }, `ldap bind failed: ${CAUSE[reason]}`);
        return INVALID;
      }
      return {
        ok: true,
        identity: {
          tenantId: route.tenantId,
          applicationId: route.applicationId,
          userId: result.userId,
          accountKind: target.accountKind,
          baseDn: route.baseDn,
          appPasswordId: result.appPasswordId ?? null,
        },
      };
    },

    async stillBound(conn, identity) {
      const fields = { tenantId: identity.tenantId, applicationId: identity.applicationId, userId: identity.userId, connectionId: conn.id };
      if (!(await deps.credentialLive(identity))) {
        deps.log('info', fields, 'ldap search refused: credential revoked, expired or its login deactivated');
        return false;
      }
      // Assignment from the cached snapshot: no extra read per search.
      if (identity.accountKind === 'person' && !(await snapshot(identity)).people.has(identity.userId)) {
        deps.log('info', fields, 'ldap search refused: person no longer assigned to the application');
        return false;
      }
      return true;
    },

    async entries(_conn, identity) {
      return (await snapshot(identity)).entries;
    },

    namingContexts(identity) {
      return [identity.baseDn];
    },
  };
}
