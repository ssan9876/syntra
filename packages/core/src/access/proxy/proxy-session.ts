import type { TenantClient } from '@syntra/db';
import { readSession } from '../../auth/session-service.js';
import { listActiveGroupsForUser } from '../../directory/group-service.js';
import { isApplicationAssigned } from '../resolve.js';

/** Who the application is told is signed in. */
export interface ProxyIdentity {
  login: string;
  email: string;
  displayName: string;
  /** Names of the person's active groups, sorted. */
  groups: string[];
}

export type ProxyIdentityResult =
  | { status: 'ok'; identity: ProxyIdentity }
  /** The Syntra session behind the cookie has ended, or its account is no longer active. */
  | { status: 'signed-out' }
  /** Signed in, and no longer assigned the application. */
  | { status: 'not-assigned' };

/**
 * Whether the holder of a forward-auth cookie may still use the application,
 * and who they are.
 *
 * This is what ends a proxy session before its cookie expires: signing out of
 * Syntra, a revoked session, a deactivated account and a removed assignment
 * all answer here. The verify endpoint keeps the answer for
 * `PROXY_IDENTITY_TTL_MS`, so each takes effect within that time.
 *
 * A request through the proxy counts as activity on the Syntra session: the
 * person is at work, in an application that has no session of its own.
 */
export async function readProxyIdentity(
  tx: TenantClient,
  input: { applicationId: string; sessionId: string; userId: string },
): Promise<ProxyIdentityResult> {
  const session = await readSession(tx, input.sessionId, { activity: true });
  if (!session || session.userId !== input.userId) return { status: 'signed-out' };

  if (!(await isApplicationAssigned(tx, session.userId, input.applicationId))) {
    return { status: 'not-assigned' };
  }

  const user = await tx.user.findUnique({
    where: { id: session.userId },
    select: { login: true, email: true, displayName: true },
  });
  if (!user) return { status: 'signed-out' };
  const groups = await listActiveGroupsForUser(tx, session.userId);

  return {
    status: 'ok',
    identity: {
      login: user.login,
      email: user.email,
      displayName: user.displayName,
      groups: groups.map((group) => group.name).sort((a, b) => a.localeCompare(b)),
    },
  };
}

/**
 * How long one API process reuses an answer from `readProxyIdentity`, and the
 * settings of a Proxy application. The documented upper bound on how long a
 * proxy session outlives a sign-out, a revocation or a removed assignment.
 */
export const PROXY_IDENTITY_TTL_MS = 30_000;
