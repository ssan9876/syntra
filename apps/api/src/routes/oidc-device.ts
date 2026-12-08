import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  deviceUserCodeRequest,
  type DeviceApprovalResponse,
  type DeviceLookupResponse,
} from '@syntra/contracts';
import {
  authorize,
  findApplication,
  findOidcClient,
  isApplicationAssigned,
  recordAuthorizationDecision,
  recordEvent,
  type OidcClientRecord,
} from '@syntra/core';
import { ProblemError } from '../plugins/problem-json.js';
import { authRateLimit } from '../plugins/rate-limit.js';
import { requireSession } from '../plugins/require-session.js';
import { clientFacts } from '../plugins/client-facts.js';
import { tenantRelyingParty } from './relying-party.js';
import { oidcProviderFor, type OidcRouteOptions } from './oidc-op.js';

type Provider = Awaited<ReturnType<typeof oidcProviderFor>>;
type DeviceCode = NonNullable<Awaited<ReturnType<Provider['DeviceCode']['findByUserCode']>>>;

/**
 * The alphabet and length oidc-provider mints user codes in (`base-20`, mask
 * `****-****`; see `provider-factory.ts`). Anything else is not a code, and is
 * answered without a lookup.
 */
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/;

/**
 * What a person typed, as the code is stored: upper case, no separators.
 *
 * The same folding as oidc-provider's own `normalize` (`lib/helpers/
 * user_codes.js`), so a code typed in lower case, with or without its dash or
 * with spaces around it, is the code the device was shown.
 */
function normalizeUserCode(input: string): string | null {
  const folded = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return USER_CODE.test(folded) ? folded : null;
}

/** The code as the device shows it: `BCDF-GHJK`. */
const displayUserCode = (normalized: string): string =>
  `${normalized.slice(0, 4)}-${normalized.slice(4)}`;

function notFound(typed: string): ProblemError {
  return new ProblemError(
    404,
    'device-code-not-found',
    'Code not found',
    `No sign-in is waiting for code ${typed.trim().slice(0, 32)}. Check the code, or start again on the device.`,
  );
}

interface PendingRequest {
  code: DeviceCode;
  normalized: string;
  client: OidcClientRecord;
  application: { id: string; name: string };
}

/**
 * The verification half of the device authorization grant (RFC 8628 section
 * 3.3), for Syntra's own web application.
 *
 * oidc-provider mints the device code and the user code, stores them and runs
 * the grant at the token endpoint. Its verification PAGES are not used: they
 * are the library's HTML behind the library's own session cookie, and the
 * interaction they start resolves before any screen names the application.
 * Here the person is signed in to Syntra first, `authorize()` decides for the
 * application the code belongs to, and only then is there anything to
 * approve.
 *
 * These three routes are the only code that marks a device code approved or
 * denied. What an approval writes onto the code is what the library's own
 * `deviceVerificationResponse` writes (`lib/actions/authorization/device.js`):
 * the account, a grant for the requested scopes, and when and how the person
 * authenticated. `oidc-device.test.ts` redeems one at the real token endpoint,
 * so a library upgrade that changes what the grant reads fails there.
 *
 * Mounted under `/api/portal`, which refuses API tokens: approving a device
 * is a person's act in a browser session.
 */
export async function registerDeviceVerificationRoutes(
  app: FastifyInstance,
  options: OidcRouteOptions,
): Promise<void> {
  app.addHook('preHandler', requireSession('portal'));

  // All three routes take a user code, and a guess sent to "approve" is as
  // much a guess as one sent to "lookup". Per address (each route) and per
  // tenant (the three together) like every route that runs `authorize()`, and
  // per person across the three below, since the person is known here and an
  // address is not one.
  const limits = authRateLimit(
    app,
    { perAddress: options.authRateLimitMax, perTenant: options.authRateLimitTenantMax },
    'oidc-device-user-code',
  );
  const perPerson = app.createRateLimit({
    max: options.authRateLimitMax,
    timeWindow: '1 minute',
    keyGenerator: (request) =>
      `device-user-code|${request.tenantId}|${request.session.userId}`,
  });

  async function countAttempt(request: FastifyRequest): Promise<void> {
    const outcome = await perPerson(request);
    if (outcome.isAllowed || !outcome.isExceeded) return;
    throw new ProblemError(
      429,
      'rate-limited',
      'Too many requests',
      `Too many codes entered. Try again in ${outcome.ttlInSeconds} seconds.`,
    );
  }

  /**
   * The pending request a user code names, or a refusal.
   *
   * Expired and never-issued read the same: the store drops an expired
   * artifact on read, so there is nothing left to tell them apart by. A code
   * whose client has since had the grant turned off is not found either.
   */
  async function pendingRequest(request: FastifyRequest, typed: string): Promise<PendingRequest> {
    const normalized = normalizeUserCode(typed);
    if (normalized === null) throw notFound(typed);

    const provider = await oidcProviderFor(request, options);
    const code = await provider.DeviceCode.findByUserCode(normalized, {
      ignoreExpiration: true,
    });
    if (!code || (code as { isExpired?: boolean }).isExpired) throw notFound(typed);

    if (code.error || code.accountId || code.consumed) {
      throw new ProblemError(
        409,
        'device-code-used',
        'Code already used',
        `Code ${displayUserCode(normalized)} was already approved or denied. Start again on the device.`,
      );
    }

    const clientId = (code as { clientId?: unknown }).clientId;
    const client =
      typeof clientId === 'string' ? await findOidcClient(request.tenantId, clientId) : null;
    if (!client?.deviceGrantEnabled) throw notFound(typed);

    const application = await request.db((tx) => findApplication(tx, client.applicationId));
    if (!application) throw notFound(typed);

    return { code, normalized, client, application: { id: application.id, name: application.name } };
  }

  /**
   * `authorize()` for the application a code belongs to, as the person
   * holding this session.
   *
   * Assignment first, then the sign-in policy: the same two checks, in the
   * same order, with the same principal as the OIDC interaction route and a
   * portal launch. Returns the allow, or the step the person has to complete
   * first; a refusal is audited and thrown.
   */
  async function decide(request: FastifyRequest, pending: PendingRequest) {
    const { userId, sessionId } = request.session;
    const { client, application } = pending;

    const refuse = async (reason: 'not-assigned' | 'policy-deny'): Promise<never> => {
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: userId,
          action: 'oidc.device_refused',
          targetType: 'Application',
          targetId: application.id,
          outcome: 'failure',
          sourceIp: request.ip,
          payload: { clientId: client.clientId, reason },
        }),
      );
      throw new ProblemError(
        403,
        'not-assigned',
        'Not available to you',
        'You are not allowed to use the application this code is for. The device was not signed in.',
      );
    };

    const assigned = await request.db((tx) =>
      isApplicationAssigned(tx, userId, application.id),
    );
    if (!assigned) return refuse('not-assigned');

    const tenant = await request.db((tx) =>
      tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }),
    );
    const decision = await authorize(request.tenantId, {
      kind: 'primary',
      // Session id only; authorize() reads the satisfied factor off the row.
      principal: { kind: 'session', userId, sessionId },
      applicationId: application.id,
      sourceIp: request.ip,
      client: clientFacts(request),
      relyingParty: tenantRelyingParty(tenant, options.publicUrl),
      scope: 'portal',
    });

    if (decision.status === 'deny') return refuse('policy-deny');
    return decision;
  }

  /** The body for a decision that is neither allow nor deny. */
  function stepReply(
    decision: Exclude<Awaited<ReturnType<typeof decide>>, { status: 'allow' }>,
  ): Extract<DeviceLookupResponse, { status: 'challenge' | 'enrol' | 'renew' }> {
    const base = {
      attemptToken: decision.attemptToken,
      expiresAt: decision.expiresAt.toISOString(),
    };
    if (decision.status === 'challenge') {
      return { status: 'challenge', ...base, acceptableFactors: decision.acceptableFactors };
    }
    if (decision.status === 'enrol') {
      return { status: 'enrol', ...base, enrollableFactors: decision.enrollableFactors };
    }
    return { status: 'renew', ...base };
  }

  /**
   * What a typed code is for. Changes nothing.
   *
   * Answers `confirm` only after `authorize()` allowed this person into the
   * application, so the confirm screen is never shown to somebody who could
   * not approve. A person who is refused leaves the code as it was: only
   * Approve and Deny below end a device's wait.
   */
  app.post('/device/lookup', limits, async (request): Promise<DeviceLookupResponse> => {
    await countAttempt(request);
    const { userCode } = deviceUserCodeRequest.parse(request.body);
    const pending = await pendingRequest(request, userCode);

    const decision = await decide(request, pending);
    if (decision.status !== 'allow') return stepReply(decision);

    return {
      status: 'confirm',
      userCode: displayUserCode(pending.normalized),
      application: pending.application,
      expiresAt: new Date((pending.code.exp ?? 0) * 1000).toISOString(),
    };
  });

  /**
   * Approve: the device is signed in as this person.
   *
   * `authorize()` runs again here and is the decision that counts. The lookup
   * above ran it for the screen; this route is reachable without that screen
   * and stands on its own.
   */
  app.post(
    '/device/approve',
    limits,
    async (request): Promise<DeviceApprovalResponse | ReturnType<typeof stepReply>> => {
      await countAttempt(request);
      const { userCode } = deviceUserCodeRequest.parse(request.body);
      const first = await pendingRequest(request, userCode);

      const decision = await decide(request, first);
      if (decision.status !== 'allow') return stepReply(decision);

      // Read again: `authorize()` took time, and somebody else may have
      // answered this code meanwhile.
      const { code, client, application, normalized } = await pendingRequest(request, userCode);
      const provider = await oidcProviderFor(request, options);

      // Only what the client is registered for. The device authorization
      // endpoint already refused anything else; this is the second read.
      const requested =
        typeof code.params?.scope === 'string' ? code.params.scope.split(' ') : [];
      const scope = requested.filter((s) => client.scopes.includes(s)).join(' ');

      // Written BEFORE the code is marked approved, as at the interaction
      // route. The token endpoint spends it; an approval with no decision
      // behind it is refused there.
      // Lives as long as the device code, not the two minutes an
      // authorization code gets: the device collects on its next poll, and a
      // device that backed off with `slow_down` may be a while.
      await recordAuthorizationDecision(request.tenantId, {
        userId: decision.userId,
        clientId: client.clientId,
        interactionUid: `device:${normalized}`,
        satisfiedFactor: decision.satisfiedFactor,
        ...(typeof code.exp === 'number' ? { expiresAt: new Date(code.exp * 1000) } : {}),
      });

      const grant = new provider.Grant({
        clientId: client.clientId,
        accountId: decision.userId,
      });
      if (scope !== '') grant.addOIDCScope(scope);
      await grant.save();

      Object.assign(code, {
        accountId: decision.userId,
        grantId: grant.jti,
        ...(scope !== '' ? { scope } : {}),
        authTime: Math.floor(request.session.createdAt.getTime() / 1000),
        ...(decision.satisfiedFactor ? { amr: [decision.satisfiedFactor] } : {}),
        // Syntra's own session id, which is what its logout tokens carry as
        // `sid` for a client that asked for one.
        ...(client.backchannelLogoutSessionRequired
          ? { sid: request.session.sessionId }
          : {}),
      });
      await code.save();

      const device = (code.deviceInfo ?? {}) as { ip?: unknown; ua?: unknown };
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: decision.userId,
          action: 'oidc.device_approved',
          targetType: 'Application',
          targetId: application.id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: {
            clientId: client.clientId,
            scope: scope === '' ? [] : scope.split(' '),
            satisfiedFactor: decision.satisfiedFactor,
            // Where the device asked from, which is not where the person
            // approved from. The pair is what an investigation wants.
            deviceIp: typeof device.ip === 'string' ? device.ip : null,
            deviceUserAgent: typeof device.ua === 'string' ? device.ua.slice(0, 256) : null,
          },
        }),
      );

      return { status: 'approved', application };
    },
  );

  /**
   * Deny: the device is told `access_denied` on its next poll.
   *
   * Needs a session and the code, and nothing else. Refusing a sign-in asks
   * for no access, so there is no `authorize()` to pass.
   */
  app.post('/device/deny', limits, async (request): Promise<DeviceApprovalResponse> => {
    await countAttempt(request);
    const { userCode } = deviceUserCodeRequest.parse(request.body);
    const { code, client, application } = await pendingRequest(request, userCode);

    Object.assign(code, {
      error: 'access_denied',
      errorDescription: 'The sign-in was denied at the verification page',
    });
    await code.save();

    await request.db((tx) =>
      recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'oidc.device_denied',
        targetType: 'Application',
        targetId: application.id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { clientId: client.clientId },
      }),
    );

    return { status: 'denied', application };
  });
}
