import { randomBytes } from 'node:crypto';
import type { AuthorizeRequest, AuthorizeResult, DenyReason, LdapCredential, RadiusReplyAttributeName } from '@syntra/core';
import {
  Attr,
  RadiusCode,
  textValue,
  type RadiusAttribute,
  type RadiusBackend,
  type RadiusLog,
  type RadiusReply,
  type RadiusRequestContext,
} from '@syntra/protocols/radius';
import type { RateLimitCounter } from '../plugins/rate-limit-store.js';
import type { RadiusClientEntry, RadiusClientRegistry } from './client-registry.js';

export interface RadiusBackendDeps {
  registry: Pick<RadiusClientRegistry, 'clientsFor'>;
  authorize: (tenantId: string, request: AuthorizeRequest) => Promise<AuthorizeResult>;
  /** The Access-Accept attributes for a login on an application. */
  replyAttributes: (tenantId: string, applicationId: string, userId: string) => Promise<{ attribute: RadiusReplyAttributeName; value: string }[]>;
  /** For log lines only: the login's id and person, when it exists. */
  lookupUser: (tenantId: string, login: string) => Promise<{ id: string; personId: string | null } | null>;
  /** Null switches rate limiting off, for tests. */
  rateLimit: RateLimitCounter | null;
  /** Requests a minute: per client address, and per tenant. */
  limits: { perAddress: number; perTenant: number };
  log: RadiusLog;
  /** How long an Access-Challenge's State is accepted. */
  challengeTtlMs?: number;
  now?: () => number;
}

/** Plain words for the log line, never sent to the client. */
const CAUSE: Record<DenyReason, string> = {
  invalid_credentials: 'wrong password or unknown login',
  app_password_expired: 'app password expired',
  throttled: 'too many failed sign-ins for this login or address',
  user_inactive: 'login is deactivated',
  account_locked: 'login is locked out',
  factor_locked: 'second-factor verification is locked',
  attempt_exhausted: 'too many wrong authenticator codes',
  not_assigned: 'person is not assigned to the application',
  password_expired: 'primary password has expired',
  policy_denied: 'sign-in policy refused it',
  factor_impossible_for_token: 'sign-in policy requires a second factor the application does not ask for',
  factor_not_enrolled: 'no authenticator app enrolled',
  factor_invalid: 'wrong authenticator code',
  factor_used_for_enrolment: 'authenticator code already used',
  attempt_invalid: 'authenticator code arrived for an attempt that ended',
};

const METHOD_REFUSED = {
  chap: 'CHAP is not supported, use PAP',
  mschap: 'MS-CHAP is not supported, use PAP',
  eap: 'EAP (802.1X) is not supported, use PAP',
  none: 'no User-Password',
} as const;

const REJECT: RadiusReply = { code: RadiusCode.accessReject, attributes: [] };
const CODE_PROMPT = 'Enter the code from your authenticator app.';
const MAX_PENDING_CHALLENGES = 10_000;

interface PendingChallenge {
  tenantId: string;
  applicationId: string;
  clientId: string;
  login: string;
  attemptToken: string;
  credential: LdapCredential;
  appPasswordId: string | null;
  expiresAt: number;
}

function integer(value: string): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(Number(value));
  return out;
}

/** The wire form of one configured reply attribute. */
export function encodeReplyAttribute(entry: { attribute: RadiusReplyAttributeName; value: string }): RadiusAttribute {
  switch (entry.attribute) {
    case 'Class':
      return textValue(Attr.class, entry.value);
    case 'Filter-Id':
      return textValue(Attr.filterId, entry.value);
    case 'Session-Timeout':
      return { type: Attr.sessionTimeout, value: integer(entry.value) };
    case 'Idle-Timeout':
      return { type: 28, value: integer(entry.value) };
  }
}

/**
 * The listener's view of Syntra: an Access-Request goes through
 * `authorize()` for the client's application, and an Access-Challenge carries
 * a State the next request must return, from the same client, for the same
 * login, within `challengeTtlMs`, once.
 */
export function createRadiusBackend(deps: RadiusBackendDeps): RadiusBackend<RadiusClientEntry> {
  const now = deps.now ?? Date.now;
  const ttl = deps.challengeTtlMs ?? 120_000;
  const challenges = new Map<string, PendingChallenge>();

  const sweep = () => {
    const t = now();
    for (const [key, pending] of challenges) if (pending.expiresAt <= t) challenges.delete(key);
    while (challenges.size >= MAX_PENDING_CHALLENGES) {
      const oldest = challenges.keys().next().value;
      if (oldest === undefined) break;
      challenges.delete(oldest);
    }
  };

  const overLimit = async (key: string, max: number): Promise<boolean> => {
    if (!deps.rateLimit) return false;
    const { hits } = await deps.rateLimit.hit(`radius-auth|${key}`, 60_000, null);
    return hits > max;
  };

  const fieldsOf = (request: RadiusRequestContext<RadiusClientEntry>) => ({
    tenantId: request.client.tenantId,
    applicationId: request.client.applicationId,
    clientId: request.client.clientId,
    client: request.client.name,
    remoteAddress: request.remoteAddress,
    nasIdentifier: request.nasIdentifier,
  });

  const facts = (request: RadiusRequestContext<RadiusClientEntry>) => ({
    clientId: request.client.clientId,
    clientName: request.client.name,
    nasIdentifier: request.nasIdentifier,
    nasIpAddress: request.nasIpAddress,
    callingStationId: request.callingStationId,
  });

  const refused = async (
    request: RadiusRequestContext<RadiusClientEntry>,
    login: string,
    result: Exclude<AuthorizeResult, { status: 'allow' }>,
  ): Promise<RadiusReply> => {
    const reason: DenyReason = result.status === 'deny' ? result.reason : 'factor_impossible_for_token';
    const user = await deps.lookupUser(request.client.tenantId, login).catch(() => null);
    deps.log(
      'info',
      { ...fieldsOf(request), userId: user?.id ?? null, personId: user?.personId ?? null, reason },
      `radius auth failed: ${CAUSE[reason]}`,
    );
    return REJECT;
  };

  const accept = async (request: RadiusRequestContext<RadiusClientEntry>, userId: string): Promise<RadiusReply> => {
    const configured = await deps.replyAttributes(request.client.tenantId, request.client.applicationId, userId);
    return { code: RadiusCode.accessAccept, attributes: configured.map(encodeReplyAttribute) };
  };

  return {
    clientsFor: (address) => deps.registry.clientsFor(address),

    describe: (client) => ({ tenantId: client.tenantId, applicationId: client.applicationId, clientId: client.clientId, client: client.name }),

    async authenticate(request) {
      const fields = fieldsOf(request);
      if (request.method !== 'pap') {
        deps.log('info', { ...fields, method: request.method }, `radius auth failed: ${METHOD_REFUSED[request.method]}`);
        return REJECT;
      }
      const login = request.userName?.trim() ?? '';
      const password = request.password?.toString('utf8') ?? '';
      if (login === '' || password === '') {
        deps.log('info', fields, 'radius auth failed: empty User-Name or User-Password');
        return REJECT;
      }
      if (
        (await overLimit(`${request.client.tenantId}|${request.remoteAddress}`, deps.limits.perAddress)) ||
        (await overLimit(request.client.tenantId, deps.limits.perTenant))
      ) {
        deps.log('warn', fields, 'radius auth failed: rate limit reached');
        return REJECT;
      }

      sweep();
      if (request.state) {
        const key = request.state.toString('hex');
        const pending = challenges.get(key);
        // Single use, whatever the outcome.
        challenges.delete(key);
        if (
          !pending ||
          pending.expiresAt <= now() ||
          pending.clientId !== request.client.clientId ||
          pending.tenantId !== request.client.tenantId ||
          pending.login.toLowerCase() !== login.toLowerCase()
        ) {
          deps.log('info', fields, 'radius auth failed: State is unknown, expired or from another client or login');
          return REJECT;
        }
        if (!/^\d{6,8}$/.test(password)) {
          deps.log('info', fields, 'radius auth failed: authenticator code is not 6 to 8 digits');
          return REJECT;
        }
        const result = await deps.authorize(pending.tenantId, {
          kind: 'radius_code',
          attemptToken: pending.attemptToken,
          code: password,
          login: pending.login,
          applicationId: pending.applicationId,
          credential: pending.credential,
          appPasswordId: pending.appPasswordId,
          sourceIp: request.remoteAddress,
          radius: facts(request),
        });
        if (result.status === 'allow') return accept(request, result.userId);
        return refused(request, login, result);
      }

      const result = await deps.authorize(request.client.tenantId, {
        kind: 'radius',
        login,
        password,
        applicationId: request.client.applicationId,
        sourceIp: request.remoteAddress,
        radius: facts(request),
      });
      if (result.status === 'allow') return accept(request, result.userId);
      if (result.status === 'challenge' && result.radius) {
        const state = randomBytes(24);
        challenges.set(state.toString('hex'), {
          tenantId: request.client.tenantId,
          applicationId: request.client.applicationId,
          clientId: request.client.clientId,
          login,
          attemptToken: result.attemptToken,
          credential: result.radius.credential,
          appPasswordId: result.radius.appPasswordId,
          expiresAt: Math.min(now() + ttl, result.expiresAt.getTime()),
        });
        return {
          code: RadiusCode.accessChallenge,
          attributes: [
            { type: Attr.state, value: state },
            textValue(Attr.replyMessage, CODE_PROMPT),
          ],
        };
      }
      return refused(request, login, result);
    },
  };
}
