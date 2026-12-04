import { withTenant } from '@syntra/db';
import {
  authorize,
  isApplicationAssigned,
  listLdapApplicationRoutes,
  loadLdapDirectory,
} from '@syntra/core';
import type { LdapLog } from '@syntra/protocols/ldap';
import type { RateLimitCounter } from '../plugins/rate-limit-store.js';
import { LdapAppRouter } from './app-router.js';
import type { LdapBackendDeps } from './backend.js';

/** The production wiring. */
export function defaultLdapBackendDeps(input: {
  rateLimit: RateLimitCounter | null;
  limits: LdapBackendDeps['limits'];
  log: LdapLog;
}): LdapBackendDeps {
  return {
    router: new LdapAppRouter(listLdapApplicationRoutes),
    authorize,
    loadSnapshot: (tenantId, applicationId) => withTenant(tenantId, (tx) => loadLdapDirectory(tx, applicationId)),
    stillValid: (identity) =>
      withTenant(identity.tenantId, async (tx) => {
        const user = await tx.user.findUnique({ where: { id: identity.userId }, select: { status: true } });
        if (user?.status !== 'active') return false;
        const app = await tx.application.findUnique({ where: { id: identity.applicationId }, select: { status: true } });
        if (app?.status !== 'active') return false;
        return identity.accountKind === 'service' || isApplicationAssigned(tx, identity.userId, identity.applicationId);
      }),
    lookupUser: (tenantId, login, kind) =>
      withTenant(tenantId, (tx) =>
        tx.user.findFirst({
          where: { login: { equals: login, mode: 'insensitive' }, kind },
          select: { id: true, personId: true },
        }),
      ),
    rateLimit: input.rateLimit,
    limits: input.limits,
    log: input.log,
  };
}
