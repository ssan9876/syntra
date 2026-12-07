import type { FastifyRequest } from 'fastify';
import {
  API_TOKEN_PREFIX,
  authorize,
  recordEvent,
  resolveApiToken,
  touchApiToken,
} from '@syntra/core';
import { ProblemError } from './problem-json.js';
import { tenantAndIpKey } from './rate-limit.js';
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
  // Mints the same setup link, mailed rather than returned.
  '/api/admin/users/:id/welcome',
  '/api/admin/users/:id/tokens',
  // App passwords are credentials too, minted by a signed-in person.
  '/api/admin/users/:id/app-passwords',
  // So is an SSH application's server token, and rotating the SSH CA needs
  // a fresh elevation.
  '/api/admin/applications/:id/ssh/server-token',
  '/api/admin/ssh/ca/rotate',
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
 * route pattern, where the prefix list above would be far too wide. Exact,
 * and per method, so the reads and edits on the same path stay
 * token-callable.
 *
 * Deleting an application is NOT here any more: a token may do it when its
 * account holds `access.delete` and its own scopes name it (see the route).
 */
export const TOKEN_DENIED_OPERATIONS: readonly { method: string; url: string }[] = [
  // Hard-deleting a person needs a fresh step-up, which a token cannot perform.
  { method: 'DELETE', url: '/api/admin/persons/:id' },
  // Backups and updates act on every tenant. Reading their state stays
  // token-callable for monitoring; changing anything, or taking a copy, is a
  // person's act, and the destructive ones need a fresh step-up.
  { method: 'POST', url: '/api/admin/backups' },
  { method: 'PUT', url: '/api/admin/backups/schedule' },
  { method: 'POST', url: '/api/admin/backups/:name/verify' },
  { method: 'POST', url: '/api/admin/backups/offsite/test' },
  { method: 'DELETE', url: '/api/admin/backups/:name' },
  { method: 'POST', url: '/api/admin/backups/:name/download' },
  { method: 'POST', url: '/api/admin/backups/upload' },
  { method: 'POST', url: '/api/admin/backups/:name/restore' },
  { method: 'POST', url: '/api/admin/update' },
  { method: 'POST', url: '/api/admin/update/rollback' },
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

  // Looked up first, so a token that matches nothing is refused here: counted
  // per address, and audited once at the start of a window and once when the
  // limit is reached, rather than written to the audit chain on every request
  // by anyone who can send a header. A token that does exist still goes
  // through `authorize()`, which is the only thing that can allow it.
  //
  // Also where the id and scopes come from: `authorize` deliberately answers
  // with a decision and not with the credential behind it.
  const resolved = await request.db((tx) => resolveApiToken(tx, token));
  if (resolved === null) {
    await refuseUnknownToken(request);
    return null;
  }

  const decision = await authorize(request.tenantId, {
    kind: 'token',
    token,
    sourceIp: request.ip,
  });

  if (decision.status !== 'allow') return null;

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

/** Unknown tokens one address may present to one tenant per minute. */
export const UNKNOWN_TOKEN_LIMIT = 10;

const unknownTokenLimiters = new WeakMap<object, ReturnType<FastifyRequest['server']['createRateLimit']>>();

/**
 * Counts an unknown token against its address, and refuses with 429 past
 * `UNKNOWN_TOKEN_LIMIT` a minute. Audits the first in each window and the one
 * that reaches the limit; the rest are only counted.
 */
async function refuseUnknownToken(request: FastifyRequest): Promise<void> {
  const create = request.server.createRateLimit;
  let limit = unknownTokenLimiters.get(create);
  if (!limit) {
    limit = create({
      max: UNKNOWN_TOKEN_LIMIT,
      timeWindow: '1 minute',
      keyGenerator: (r) => `token-unknown|${tenantAndIpKey(r)}`,
    });
    unknownTokenLimiters.set(create, limit);
  }

  const outcome = await limit(request);
  // `isAllowed` is the allow-list answer, and this limiter has no allow-list.
  if (outcome.isAllowed) return;
  if (outcome.isExceeded) {
    throw new ProblemError(
      429,
      'rate-limited',
      'Too many requests',
      `Too many unknown API tokens from this address. Try again in ${outcome.ttlInSeconds} seconds.`,
    );
  }

  const failures = UNKNOWN_TOKEN_LIMIT - outcome.remaining;
  if (failures !== 1 && failures !== UNKNOWN_TOKEN_LIMIT) return;
  await request.db((tx) =>
    recordEvent(tx, {
      actorUserId: null,
      action: 'auth.token_denied',
      targetType: 'ApiToken',
      targetId: null,
      outcome: 'failure',
      sourceIp: request.ip,
      payload: {
        reason: 'invalid_credentials',
        failuresThisMinute: failures,
        ...(failures === UNKNOWN_TOKEN_LIMIT ? { limitReached: true } : {}),
      },
    }),
  );
}
