import { withTenant } from '@syntra/db';
import {
  authorize,
  appPasswordStillLive,
  caseInsensitiveEquals,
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
    credentialLive: (identity) =>
      withTenant(identity.tenantId, async (tx) => {
        if (identity.appPasswordId) return appPasswordStillLive(tx, identity.appPasswordId, new Date());
        const user = await tx.user.findFirst({ where: { id: identity.userId, status: 'active' }, select: { id: true } });
        if (!user) return false;
        const app = await tx.application.findFirst({
          where: { id: identity.applicationId, status: 'active', type: 'ldap' },
          select: { id: true },
        });
        return app !== null;
      }),
    lookupUser: (tenantId, login, kind) =>
      withTenant(tenantId, (tx) =>
        tx.user.findFirst({
          where: { login: caseInsensitiveEquals(login), kind },
          select: { id: true, personId: true },
        }),
      ),
    rateLimit: input.rateLimit,
    limits: input.limits,
    log: input.log,
  };
}
