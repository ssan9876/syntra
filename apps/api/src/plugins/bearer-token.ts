import type { FastifyRequest } from 'fastify';
import { API_TOKEN_PREFIX, authorize, resolveApiToken, touchApiToken } from '@syntra/core';
import type { RequestPrincipal } from './require-session.js';

/**
 * The route patterns a machine token is refused at, whatever it holds.
 *
 * A prefix list rather than a check inside each route, so adding a route to a
 * guarded family does not mean remembering this file — and an entry here is a
 * decision somebody reads rather than an absence somebody has to notice.
 *
 * Each one is refused for a different reason:
 *
 * - `/api/auth` — signing in, elevating, changing a password. A token is
 *   already authenticated, so there is nothing here for it to do, and a token
 *   that could elevate would be a token that could mint a session. That is a
 *   credential upgrade, and the whole point of a bearer token is that it does
 *   not get one.
 * - `/api/portal` — a machine has no applications to launch, and no person
 *   whose access the portal would be showing.
 * - The password routes — handing a program the ability to set a HUMAN's
 *   credential is a different authority from managing the directory, and it is
 *   not one this slice grants. `directory.write` gets you a display name, not
 *   somebody's password.
 * - The TOKEN routes — a credential that can mint credentials is a credential
 *   whose revocation does not end its authority. A stolen token holding
 *   `token.manage` would issue a second token, and revoking the first would
 *   leave the second working with nobody having any reason to look for it.
 *   Minting a machine credential is a thing a person does.
 * - The TENANT-WIDE session revoke — it demands step-up, a freshly elevated
 *   administrative session, and a token cannot elevate. Letting one through
 *   would make a single leaked bearer credential a button that signs every
 *   person in the organization out, which is a denial of service on demand
 *   rather than an incident-response tool.
 * - The TENANT DELETION routes -- erasing a tenant is four-eyes and needs a
 *   freshly stepped-up session as its evidence. A token has no step-up, and
 *   an integration that could request or approve an erasure would make the
 *   second pair of eyes a script.
 * - SEPARATION OF DUTIES and BREAK-GLASS -- deciding a held privileged
 *   change needs a stepped-up session, and so does every emergency-access
 *   decision; a second pair of eyes that could be an integration is not one.
 */
export const TOKEN_DENIED_ROUTES: readonly string[] = [
  '/api/auth',
  '/api/portal',
  '/api/admin/users/:id/password',
  '/api/admin/users/:id/password-setup',
  '/api/admin/users/:id/tokens',
  // App passwords are credentials too, minted by a signed-in person.
  '/api/admin/users/:id/app-passwords',
  '/api/admin/sessions/revoke',
  '/api/admin/tenant/deletion',
  '/api/admin/change-control',
  '/api/admin/break-glass',
  // Erasing a person is decided by two people, each signed in (backlog #70).
  '/api/admin/privacy/cases/:id/erasure',
  // Sending a created account's one-time password link to an address the
  // caller chooses is the password routes' authority, and needs a step-up a
  // token cannot perform.
  '/api/admin/targets/:id/accounts/:personId/send-login-info',
];

/**
 * Single OPERATIONS a machine token is refused at: one method on one exact
 * route pattern, where the prefix list above would be far too wide.
 *
 * `/api/admin/applications/:id` is the example that needed it. Deleting an
 * application demands a freshly stepped-up session, which a token cannot have
 * -- but listing it above as a prefix would also refuse the token every read
 * and every edit under `/applications/:id/...`, which integrations use. Exact,
 * and per method, so `GET` and `PUT` on the same path stay token-callable.
 *
 * - DELETING AN APPLICATION -- every user assigned it loses single sign-on
 *   the moment it commits, and its relying party's tokens die with it. A
 *   leaked token that could press it would be an outage on demand.
 */
export const TOKEN_DENIED_OPERATIONS: readonly { method: string; url: string }[] = [
  { method: 'DELETE', url: '/api/admin/applications/:id' },
  // Hard-deleting a person needs a fresh step-up, which a token cannot perform.
  { method: 'DELETE', url: '/api/admin/persons/:id' },
];

export function routeRefusesTokens(routePattern: string | undefined, method?: string): boolean {
  if (routePattern === undefined) return false;
  if (TOKEN_DENIED_ROUTES.some((denied) => routePattern.startsWith(denied))) return true;
  return (
    method !== undefined &&
    TOKEN_DENIED_OPERATIONS.some(
      (denied) => denied.url === routePattern && denied.method === method.toUpperCase(),
    )
  );
}

/** The value after `Bearer `, when it looks like one of ours. */
export function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (header === undefined || !header.startsWith('Bearer ')) return null;
  const value = header.slice('Bearer '.length).trim();
  // Only a token this product issued. An OAuth access token presented here by
  // mistake is not something to hash and look up.
  return value.startsWith(API_TOKEN_PREFIX) ? value : null;
}

/**
 * Turns a presented token into a principal, through `authorize()`.
 *
 * Never resolves the token and trusts it. `authorize({ kind: 'token' })` is
 * what applies account status and policy, and going around it here would be
 * building the exemption the design document argues against — one function
 * call later, and much harder to notice.
 *
 * Returns null for every refusal, in one shape. The audit log inside
 * `authorize` records which refusal it was.
 */
export async function resolveBearerPrincipal(
  request: FastifyRequest,
): Promise<RequestPrincipal | null> {
  const token = bearerToken(request);
  if (token === null) return null;

  const decision = await authorize(request.tenantId, {
    kind: 'token',
    token,
    sourceIp: request.ip,
  });

  if (decision.status !== 'allow') return null;

  // Read again for the id and scopes. `authorize` deliberately answers with a
  // decision and not with the credential behind it -- widening its result to
  // carry token fields would put an API concern in the chokepoint's contract.
  const resolved = await request.db((tx) => resolveApiToken(tx, token));
  if (resolved === null) return null;

  // AFTER the decision, never before: a token that was refused has not been
  // used, and recording it as used would make a rejected credential look
  // active on the screen an operator uses to find dormant ones.
  await request.db((tx) => touchApiToken(tx, resolved.id));

  return {
    sessionId: resolved.id,
    userId: decision.userId,
    scope: 'admin',
    satisfiedFactor: null,
    createdAt: new Date(),
    viaToken: true,
    tokenScopes: resolved.scopes,
  };
}
