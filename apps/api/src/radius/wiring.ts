import { withTenant } from '@syntra/db';
import {
  authorize,
  caseInsensitiveEquals,
  listRadiusClientRoutes,
  radiusReplyAttributesFor,
  readRadiusClientSecret,
  type MasterKeyProvider,
} from '@syntra/core';
import type { RadiusLog } from '@syntra/protocols/radius';
import type { RateLimitCounter } from '../plugins/rate-limit-store.js';
import type { RadiusBackendDeps } from './backend.js';
import { RadiusClientRegistry } from './client-registry.js';

/** The registry of clients, unsealing each shared secret with `provider`. */
export function radiusClientRegistry(provider: MasterKeyProvider, log: RadiusLog, ttlMs?: number): RadiusClientRegistry {
  return new RadiusClientRegistry(
    listRadiusClientRoutes,
    (route) => readRadiusClientSecret(route.tenantId, provider, route.secretName),
    (route, cause) =>
      log('error', { tenantId: route.tenantId, applicationId: route.applicationId, clientId: route.clientId, client: route.name }, `radius client skipped: ${cause}`),
    ttlMs,
  );
}

/** The production wiring. */
export function defaultRadiusBackendDeps(input: {
  registry: RadiusClientRegistry;
  rateLimit: RateLimitCounter | null;
  limits: RadiusBackendDeps['limits'];
  log: RadiusLog;
}): RadiusBackendDeps {
  return {
    registry: input.registry,
    authorize,
    replyAttributes: (tenantId, applicationId, userId) => withTenant(tenantId, (tx) => radiusReplyAttributesFor(tx, applicationId, userId)),
    lookupUser: (tenantId, login) =>
      withTenant(tenantId, (tx) =>
        tx.user.findFirst({ where: { login: caseInsensitiveEquals(login) }, select: { id: true, personId: true } }),
      ),
    rateLimit: input.rateLimit,
    limits: input.limits,
    log: input.log,
  };
}
