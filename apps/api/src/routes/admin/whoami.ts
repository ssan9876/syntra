import type { FastifyInstance } from 'fastify';
import type { WhoamiResponse } from '@syntra/contracts';
import { permissionsForUser } from '@syntra/core';
import { ProblemError } from '../../plugins/problem-json.js';
import { requireSession } from '../../plugins/require-session.js';
import { tokenScopeAllows } from '../../plugins/require-permission.js';

/**
 * `GET /whoami`: who a request is, as the server sees it.
 *
 * The one read a token can make about itself. `/api/auth/session` refuses
 * tokens, and a command-line client or an integration needs to tell a token
 * that works from one that holds the wrong scopes without trying a write.
 *
 * `permissions` is computed the way `requirePermission` decides: a permission
 * the account holds tenant-wide (as `hasPermission` with no unit answers),
 * admitted by the token's scopes. A role assigned within one org unit is not listed here,
 * because no route that takes no unit would accept it.
 */
export async function registerAdminWhoamiRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  app.get('/whoami', async (request): Promise<WhoamiResponse> => {
    const { userId, viaToken, sessionId, tokenScopes } = request.session;
    return request.db(async (tx) => {
      const [user, tenant, token, held, tenantWide] = await Promise.all([
        tx.user.findUnique({
          where: { id: userId },
          select: { id: true, login: true, displayName: true, email: true, kind: true },
        }),
        tx.tenant.findUniqueOrThrow({
          where: { id: request.tenantId },
          select: { id: true, name: true, slug: true },
        }),
        viaToken
          ? tx.apiToken.findUnique({
              where: { id: sessionId },
              select: { id: true, name: true, expiresAt: true },
            })
          : Promise.resolve(null),
        // Every permission the roles grant, with the operator-only ones
        // already removed outside the operator tenant...
        permissionsForUser(tx, userId),
        // ...of which only the unscoped assignments count tenant-wide, as in
        // `hasPermission` asked with no unit.
        tx.roleAssignment.findMany({
          where: { userId, scopeOrgUnitId: null },
          select: { role: { select: { permissions: true } } },
        }),
      ]);
      if (!user) throw new ProblemError(401, 'unauthenticated', 'Unauthenticated');

      const unscoped = new Set(tenantWide.flatMap((assignment) => assignment.role.permissions));
      const permissions = [...held]
        .filter((permission) => unscoped.has(permission) && tokenScopeAllows(request, permission))
        .sort();

      return {
        account: user,
        tenant,
        credential: {
          kind: viaToken ? 'token' : 'session',
          tokenId: token?.id ?? null,
          tokenName: token?.name ?? null,
          scopes: viaToken ? [...tokenScopes].sort() : [],
          expiresAt: token?.expiresAt?.toISOString() ?? null,
        },
        permissions,
      };
    });
  });
}
