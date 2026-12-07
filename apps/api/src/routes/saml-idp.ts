import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import formbody from '@fastify/formbody';
import { idParam } from '@syntra/contracts';
import {
  authorize,
  browserBindingDigest,
  collectSubjectFacts,
  consumeParkedAuthnRequest,
  createSamlLogoutChain,
  endSessions,
  endSsoSessions,
  ensureActiveKey,
  findApplication,
  findFrontChannelDelivery,
  findParkedAuthnRequest,
  findSamlConfigByEntityId,
  findSamlConfigForApplication,
  findSamlLogoutChain,
  finishSamlLogoutChain,
  isApplicationAssigned,
  markFrontChannelHopSent,
  nextFrontChannelHop,
  recordFrontChannelAnswer,
  isSessionTokenLive,
  listClaimMappings,
  loadActiveKey,
  type MasterKeyProvider,
  newBrowserBinding,
  parkAuthnRequest,
  publishedKeys,
  recordEvent,
  resolveAcsUrl,
  resolveClaims,
  resolveSession,
  revokeSession,
  startSamlSsoSession,
  type ParkedAuthnRequest,
  type SamlConfigRecord,
} from '@syntra/core';
import {
  buildIdpMetadata,
  buildLogoutRequest,
  buildLogoutResponse,
  buildSignedAssertion,
  buildSignedResponse,
  signResponseDocument,
  decodePostMessage,
  decodeRedirectMessage,
  encryptAssertion,
  logoutPostForm,
  parseAuthnRequest,
  parseLogoutRequest,
  parseLogoutResponse,
  parseXml,
  postBindingForm,
  redirectBindingUrl,
  SAML_STATUS_SUCCESS,
  selectElements,
  signLogoutMessage,
  type SigningMaterial,
  xmlText,
  verifyPostSignature,
  verifyRedirectSignature,
  buildRstr,
  passiveResponseForm,
  parsePassiveRequest,
  SIGN_IN as WSFED_SIGN_IN,
  SIGN_OUT as WSFED_SIGN_OUT,
  SIGN_OUT_CLEANUP as WSFED_SIGN_OUT_CLEANUP,
} from '@syntra/protocols';
import { ProblemError } from '../plugins/problem-json.js';
import { authRateLimit } from '../plugins/rate-limit.js';
import { SESSION_COOKIE } from '../plugins/require-session.js';
import { assertProtocolHost, tenantProtocolIdentity } from './protocol-identity.js';
import { challengeRedirect } from './session-reply.js';
import { tenantRelyingParty } from './relying-party.js';
import { clientFacts } from '../plugins/client-facts.js';

/**
 * The SAML authentication context class that corresponds to the factor the
 * session was actually established with. A service provider that makes its own
 * decisions from the AuthnContext gets an honest answer rather than a constant.
 */
const AUTHN_CONTEXT: Record<string, string> = {
  totp: 'urn:oasis:names:tc:SAML:2.0:ac:classes:TimeSyncToken',
  webauthn: 'urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorContract',
  recovery_code: 'urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport',
};
const DEFAULT_AUTHN_CONTEXT =
  'urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport';

/**
 * The cookie that ties a parked sign-in request to the browser that started
 * it.
 *
 * Without it, the handle in `/saml/continue?handle=...` is an unbound bearer
 * credential: whoever can make Syntra park a request can read the handle out
 * of the 302 `Location` and hand that URL to a logged-in victim, which mints
 * an assertion *for the victim* and auto-posts it to the service provider's
 * real ACS. That is login CSRF reached around `allowIdpInitiated: false`, the
 * very setting whose purpose is to suppress it, and nothing else on the parked
 * row identifies a browser.
 *
 * `wantAuthnRequestsSigned` now defaults to true (ruling A2-10), which raises
 * the bar to "whoever holds the service provider's signing key" — but this
 * binding is the control that does not depend on that setting, and an
 * application whose administrator deliberately turned it off still has it.
 *
 * The value is a nonce, not a session: the sign-in it eventually authenticates
 * need not exist yet, and forcing a session first would break the ordinary
 * "service provider sends you here, then you log in" flow. Only its digest is
 * stored, so the row is not a credential.
 *
 * Scoped to `/saml`, because no other route reads it. `sameSite: 'lax'`
 * matches the session cookie; it is not what makes this safe — a Lax cookie
 * *is* sent on a cross-site top-level GET, which is exactly the shape of the
 * attack — the binding check is. A network attacker who can write cookies for
 * the tenant host (plain HTTP, or a sibling host under the registrable domain)
 * can still toss a nonce of their own choosing; that is the same exposure the
 * session cookie already has, and the answer to it is HTTPS and one host per
 * tenant rather than a second cookie scheme here.
 */
const SAML_BINDING_COOKIE = 'syntra_saml_bind';

const samlBindingCookieOptions = (secure: boolean) => ({
  httpOnly: true,
  sameSite: 'lax' as const,
  path: '/saml',
  // From PUBLIC_URL's scheme, for the reason `sessionCookieOptions` gives:
  // NODE_ENV is set nowhere in the lab deployment, so this cookie went out
  // without `Secure` on the one instance that is actually behind TLS.
  secure,
  // Comfortably longer than a parked request's ten minutes, so the row is what
  // expires the flow and not the cookie, and re-issued on every park.
  maxAge: 30 * 60,
});

/**
 * The binding digest to park a request under, setting the cookie if this
 * browser has none yet.
 *
 * The existing nonce is reused rather than replaced because one browser can
 * have several sign-ins in flight at once — two tabs entering two service
 * providers — and a fresh nonce per park would invalidate every earlier tab's
 * handle.
 */
function bindBrowser(request: FastifyRequest, reply: FastifyReply): string {
  const existing = request.cookies[SAML_BINDING_COOKIE];
  if (typeof existing === 'string' && existing !== '') {
    return browserBindingDigest(existing);
  }
  const { nonce, digest } = newBrowserBinding();
  reply.setCookie(
    SAML_BINDING_COOKIE,
    nonce,
    samlBindingCookieOptions(request.server.cookieSecure),
  );
  return digest;
}

/**
 * The same binding for a browser sign-out (`SamlLogoutChain`): the portal's
 * sign-out sets it from `/api/auth/logout`, and every hop of the chain under
 * `/saml` reads it back. A chain id without this browser's cookie is nothing.
 */
export const bindSamlBrowser = bindBrowser;

/** This browser's binding digest, or null when it has no binding cookie. */
function presentedBinding(request: FastifyRequest): string | null {
  const nonce = request.cookies[SAML_BINDING_COOKIE];
  return typeof nonce === 'string' && nonce !== '' ? browserBindingDigest(nonce) : null;
}

/** Whether a POST-binding message carries an enveloped signature on its root. */
function hasEnvelopedSignature(xml: string): boolean {
  return (
    selectElements(
      parseXml(xml).documentElement!,
      "./*[local-name(.)='Signature' and namespace-uri(.)='http://www.w3.org/2000/09/xmldsig#']",
    ).length > 0
  );
}

/**
 * The page a browser sign-out ends on when some applications were not
 * signed out. Their names are escaped: an application name is typed by an
 * administrator and this page is HTML.
 */
function notSignedOutNotice(names: string[]): string {
  return (
    `<h1>Signed out of Syntra</h1>` +
    `<p>Not signed out of ${names.length === 1 ? '1 application' : `${names.length} applications`}: ` +
    `${names.map((name) => xmlText(name)).join(', ')}. Sign out of ${names.length === 1 ? 'it' : 'them'} there, or close the browser.</p>`
  );
}

function signedOutPage(names: string[]): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><title>Signed out</title></head><body>` +
    notSignedOutNotice(names) +
    `<p><a href="/login">Sign in again</a></p></body></html>`
  );
}

/**
 * The raw query substring an HTTP-Redirect signature covers.
 *
 * Lifted out of `request.raw.url` rather than rebuilt from `request.query`,
 * because the signature is over the sender's exact bytes: their
 * percent-encoding, their parameter order, and only the parameters the
 * standard names — `SAMLRequest` (or `SAMLResponse`), then `RelayState` if it
 * is present, then `SigAlg`, in that order and no other. Re-encoding a parsed
 * object produces different bytes and every legitimately signed request fails.
 *
 * `RelayState` is included only when it actually appears, because the sender
 * signed what it sent: adding an empty one changes the bytes.
 *
 * Exported so Task 9's single-logout handler can call it for `SAMLResponse`.
 */
export function signedRedirectQuery(
  rawUrl: string,
  parameter: 'SAMLRequest' | 'SAMLResponse',
): string {
  const start = rawUrl.indexOf('?');
  const query = start < 0 ? '' : rawUrl.slice(start + 1);

  const take = (name: string): string | null => {
    const match = query.match(new RegExp(`(?:^|&)(${name}=[^&]*)`));
    return match ? match[1]! : null;
  };

  const message = take(parameter);
  const sigAlg = take('SigAlg');
  if (message === null || sigAlg === null) {
    throw new ProblemError(400, 'saml-bad-request', 'Malformed SAML request');
  }

  const relayState = take('RelayState');
  return relayState === null
    ? `${message}&${sigAlg}`
    : `${message}&${relayState}&${sigAlg}`;
}

export interface SamlRouteOptions {
  publicUrl: string;
  keyProvider: MasterKeyProvider;
  authRateLimitMax: number;
  authRateLimitTenantMax: number;
}

/**
 * Runs a decode or a parse over attacker-supplied bytes and turns a failure
 * into a 400.
 *
 * `parseXml`, `parseAuthnRequest`, `parseLogoutRequest` and the two decoders
 * all throw a plain `Error`, and `problem-json.ts` maps anything that is not a
 * `ProblemError` to a bare 500 — correctly, because an unrecognised throw is a
 * bug. So every malformed unauthenticated SAML input answered 500: undeflated
 * bytes, deflated garbage, a wrong root element, a decompression bomb, a
 * truncated assertion, single-logout garbage. A 500 says "Syntra is broken";
 * these all mean "your message is not a SAML message", and the distinction is
 * the difference between a service provider's integrator fixing their side and
 * filing a bug here. It also keeps a parser failure out of the 5xx alerting
 * that ought to mean something.
 *
 * A `ProblemError` raised inside is passed through untouched — `verify`'s
 * `signedRedirectQuery` already raises its own 400 and must not be relabelled.
 *
 * The parser's own message rides along as `detail`. It is derived entirely
 * from the caller's own bytes and names no server state.
 */
function readSamlInput<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof ProblemError) throw cause;
    throw new ProblemError(
      400,
      'saml-malformed',
      `Malformed ${what}`,
      cause instanceof Error ? cause.message : undefined,
    );
  }
}

/**
 * One value for a parameter, or a refusal.
 *
 * Fastify hands back an array when a parameter appears more than once, and the
 * previous `typeof x === 'string'` guards quietly turned that into `null`. For
 * `RelayState` on the Redirect binding that is a divergence between the bytes
 * that were verified and the value that is acted on: `signedRedirectQuery`
 * takes the *first* occurrence into the signed string, the signature checks
 * out over it, and then the route parks nothing. The effect is deep-link
 * denial rather than forgery, but "the signature covered something other than
 * what we used" is not a property to leave standing anywhere in a SAML
 * implementation. A duplicated parameter is refused instead: it has no
 * legitimate sender.
 */
function singleValued(
  source: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  const value = source?.[name];
  if (value === undefined || typeof value === 'string') return value;
  throw new ProblemError(
    400,
    'saml-bad-request',
    'Duplicate SAML parameter',
    `${name} was sent more than once.`,
  );
}

/**
 * The refusal an operator has to be able to act on without reading a Prisma
 * model.
 *
 * `wantAuthnRequestsSigned` defaults to true (ruling A2-10), which means the
 * commonest first-run failure for a newly registered service provider is a
 * signature check the administrator did not know was on. The setting is named
 * literally, the application is named by the name they see in the console, and
 * both ways out are spelled out — register the certificate, or turn the
 * requirement off for that application deliberately. They are also carried as
 * RFC 9457 extension members so a client can branch on them rather than
 * parsing the prose.
 *
 * The application's name is disclosed to a caller who has already presented a
 * registered service provider entity ID, which is a value published in that
 * service provider's own metadata. The exposure is a display name to somebody
 * who already knows the integration exists; the alternative — an error that
 * makes the administrator go and read `schema.prisma` — costs more.
 */
async function signedRequestRefusal(
  request: FastifyRequest,
  config: SamlConfigRecord,
  refusal:
    | { kind: 'no-certificate'; message: 'AuthnRequest' | 'LogoutRequest' }
    | { kind: 'bad-signature'; message: 'AuthnRequest' | 'LogoutRequest' },
): Promise<ProblemError> {
  const application = await request.db((tx) =>
    findApplication(tx, config.applicationId),
  );
  const name = application?.name ?? config.applicationId;

  // Recorded, not merely answered. A service provider whose signing has broken
  // and an attacker probing signatures look identical from the log otherwise,
  // because a 400 and a server log line are neither queryable nor
  // tamper-evident. `saml.acs_refused` already exists for the sibling case --
  // a request naming an address that is not on the allowlist -- and this is
  // the same class of event.
  await request.db((tx) =>
    recordEvent(tx, {
      actorUserId: null,
      action: 'saml.signature_refused',
      targetType: 'Application',
      targetId: config.applicationId,
      outcome: 'failure',
      sourceIp: request.ip,
      payload: {
        spEntityId: config.spEntityId,
        message: refusal.message,
        reason: refusal.kind,
      },
    }),
  );
  const shared =
    `"${name}" requires signed ${refusal.message}s.`;
  const extensions = {
    application: name,
    applicationId: config.applicationId,
    spEntityId: config.spEntityId,
    setting: 'wantAuthnRequestsSigned',
  };

  return refusal.kind === 'no-certificate'
    ? new ProblemError(
        409,
        'saml-no-certificate',
        'No signing certificate registered',
        `${shared} Register the service provider's signing certificate, or set ` +
          `"wantAuthnRequestsSigned" to false.`,
        extensions,
      )
    : new ProblemError(
        400,
        'saml-bad-signature',
        `Invalid ${refusal.message === 'LogoutRequest' ? 'logout' : 'request'} signature`,
        `${shared} No registered certificate verifies this request. Have the service ` +
          `provider sign its requests, or set "wantAuthnRequestsSigned" to false.`,
        extensions,
      );
}

/** Reads the tenant row every SAML route needs, once. */
export async function samlContext(
  request: FastifyRequest,
  options: { publicUrl: string },
) {
  const tenant = await request.db((tx) =>
    tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }),
  );
  const identity = tenantProtocolIdentity(tenant, options.publicUrl);
  assertProtocolHost(request, identity);
  return { tenant, identity };
}

export async function registerSamlIdpRoutes(
  app: FastifyInstance,
  options: SamlRouteOptions,
): Promise<void> {
  // Scoped to this plugin by Fastify's encapsulation. Registering it at the
  // root would drain the body of every `/oidc/*` request, which oidc-provider
  // reads from the raw stream itself — Task 11 depends on that, and Task 11's
  // boundary test asserts the root has no such parser.
  await app.register(formbody);

  const rateLimited = {
    // A SAML SSO endpoint evaluates policy and can mint an attempt, so it is a
    // credential-issuing endpoint whatever the URL suggests. Both dimensions,
    // exactly as portal.ts does: the per-address half alone is bounded only by
    // how many addresses the attacker has, and a second `app.rateLimit()` hook
    // would be silently inert.
    //
    // `/saml/metadata` carries it too. It is unauthenticated, it is where a
    // tenant's SAML key comes into existence on a cold tenant — RSA-2048
    // generation plus a self-signed certificate, well over a second — and even
    // warm it costs three transactions and a vault decrypt per call. Task 7
    // deliberately kept `ensureActiveKey` out of `completeSso` to keep key
    // generation off "an unauthenticated rate-limited endpoint" and then put
    // it on an unauthenticated *un*rate-limited one, because `app.ts` registers
    // `@fastify/rate-limit` with `global: false` and these two routes named no
    // limit of their own.
    ...authRateLimit(
      app,
      { perAddress: options.authRateLimitMax, perTenant: options.authRateLimitTenantMax },
      'saml-idp',
    ),
  };

  /**
   * The tenant's IdP metadata.
   *
   * Also served at `/metadata/:applicationId`, because spec section 7 asks for
   * a per-application endpoint: the document is identical for every
   * application in a tenant — one entity ID, one key set — but an
   * administrator wiring up one service provider wants a URL they can copy
   * from that application's page and hand to its vendor, and a shared URL
   * invites the question of whether it is really shared. The path parameter is
   * validated so a mistyped id is a 404 rather than a document naming an
   * application that does not exist.
   */
  const metadata = async (request: FastifyRequest, reply: FastifyReply) => {
    const { tenant, identity } = await samlContext(request, options);
    // `idParam.parse`, not a cast. This route is UNAUTHENTICATED, and a
    // malformed id reached Prisma as a uuid it could not read: a bare 500 and
    // a stack trace in the log for anybody who can reach the host and type a
    // URL. The comment above already claimed the parameter was validated.
    const raw = (request.params as { applicationId?: string }).applicationId;
    if (raw !== undefined) {
      const { id: applicationId } = idParam.parse({ id: raw });
      const application = await request.db((tx) => findApplication(tx, applicationId));
      if (!application || application.type !== 'saml') {
        throw new ProblemError(404, 'not-found', 'No such SAML application');
      }
    }

    // A backstop, not the seam. The tenant's SAML key is created when a
    // `SamlConfig` is written (`saveSamlConfig`), which is the moment a tenant
    // commits to being an identity provider; this call covers the tenant that
    // has configured nothing yet and whose administrator is fetching metadata
    // to hand to a vendor. Generation is expensive and must not sit inside a
    // transaction; the service opens its own.
    await ensureActiveKey(request.tenantId, options.keyProvider, 'saml', {
      commonName: identity.acsHost,
    });
    const keys = await publishedKeys(request.tenantId, 'saml');

    const xml = buildIdpMetadata({
      entityId: identity.entityId,
      ssoUrl: identity.ssoUrl,
      sloUrl: identity.sloUrl,
      nameIdFormats: [
        'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
        'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
        'urn:oasis:names:tc:SAML:2.0:nameid-format:transient',
      ],
      certificates: keys.flatMap((k) => (k.certificate ? [k.certificate] : [])),
      // Published only when some application in this tenant actually accepts
      // WS-Fed. Advertising the endpoint otherwise invites a relying party to
      // configure itself against a door that answers 404 for every realm.
      wsFedUrl: (await request.db((tx) => tx.samlConfig.count({ where: { wsFedEnabled: true } })))
        > 0
        ? identity.wsFedUrl
        : null,
    });

    void tenant;
    return reply
      .type('application/samlmetadata+xml')
      .header('cache-control', 'public, max-age=300')
      .send(xml);
  };

  app.get('/metadata', rateLimited, metadata);
  app.get('/metadata/:applicationId', rateLimited, metadata);

  /**
   * Validates an incoming AuthnRequest, parks it, and continues.
   *
   * `verify` is the binding-specific half: XML-DSig over the document for
   * HTTP-POST, a detached signature over the raw query string for
   * HTTP-Redirect (Task 8). It returns the bytes that were signed, or `''`
   * when the binding's signature does not carry the document — and null on
   * failure. Everything after `resolveAcsUrl` is identical for both bindings.
   */
  const beginSso = async (
    request: FastifyRequest,
    reply: FastifyReply,
    input: {
      xml: string;
      relayState: string | null;
      verify: (config: SamlConfigRecord) => string | null;
    },
  ) => {
    const { tenant, identity } = await samlContext(request, options);

    // Parsed only to find out who is asking. Nothing on it is acted on until
    // the signature check below, and the ACS URL is not acted on until
    // `resolveAcsUrl`.
    const unverified = readSamlInput('AuthnRequest', () => parseAuthnRequest(input.xml));

    const config = await request.db((tx) =>
      findSamlConfigByEntityId(tx, unverified.issuer),
    );
    if (!config) {
      // An unknown service provider and a disabled one read alike, so the
      // catalogue cannot be enumerated from an unauthenticated endpoint.
      throw new ProblemError(404, 'saml-unknown-sp', 'Unknown service provider');
    }

    let trusted = unverified;
    if (config.wantAuthnRequestsSigned) {
      if (config.spCertificates.length === 0) {
        throw await signedRequestRefusal(request, config, {
          kind: 'no-certificate', message: 'AuthnRequest',
        });
      }
      const verified = input.verify(config);
      if (verified === null) {
        throw await signedRequestRefusal(request, config, {
          kind: 'bad-signature', message: 'AuthnRequest',
        });
      }
      // Re-parsed from the VERIFIED bytes, never from the document that
      // arrived. That document may carry a second, forged AuthnRequest beside
      // the signed one.
      if (verified !== '') {
        trusted = readSamlInput('AuthnRequest', () => parseAuthnRequest(verified));
      }
    }

    const acsUrl = resolveAcsUrl(config, trusted.acsUrl);
    if (acsUrl === null) {
      // The request named a delivery address that is not on the allowlist.
      // Refusing rather than falling back is the whole point: a fallback would
      // post a valid signed assertion for a real user to whatever address the
      // request asked for.
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: null,
          action: 'saml.acs_refused',
          targetType: 'Application',
          targetId: config.applicationId,
          outcome: 'failure',
          sourceIp: request.ip,
          payload: { requested: trusted.acsUrl, spEntityId: config.spEntityId },
        }),
      );
      throw new ProblemError(
        400, 'saml-acs-not-allowed',
        'That assertion consumer service URL is not registered for this application',
      );
    }

    const parked = await parkAuthnRequest(request.tenantId, {
      applicationId: config.applicationId,
      requestId: trusted.id,
      acsUrl,
      relayState: input.relayState,
      protocol: 'saml',
      forceAuthn: trusted.forceAuthn,
      browserBinding: bindBrowser(request, reply),
    });

    return completeSso(request, reply, { tenant, identity, config, parked });
  };

  app.post('/sso', rateLimited, async (request, reply) => {
    const body = request.body as Record<string, unknown> | undefined;
    const encoded = singleValued(body, 'SAMLRequest');
    if (encoded === undefined || encoded === '') {
      throw new ProblemError(400, 'saml-bad-request', 'No SAMLRequest');
    }
    const xml = readSamlInput('SAMLRequest', () => decodePostMessage(encoded));
    return beginSso(request, reply, {
      xml,
      relayState: singleValued(body, 'RelayState') ?? null,
      verify: (config) =>
        readSamlInput('SAMLRequest', () =>
          verifyPostSignature(xml, config.spCertificates),
        ),
    });
  });

  app.get('/sso', rateLimited, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const encoded = singleValued(query, 'SAMLRequest');
    if (encoded === undefined || encoded === '') {
      throw new ProblemError(400, 'saml-bad-request', 'No SAMLRequest');
    }
    const xml = readSamlInput('SAMLRequest', () => decodeRedirectMessage(encoded));

    return beginSso(request, reply, {
      xml,
      relayState: singleValued(query, 'RelayState') ?? null,
      // The detached signature authenticates the query string, not the
      // document, so there are no verified bytes to re-parse — hence `''`
      // rather than the XML. `beginSso` keeps its already-parsed request in
      // that case, which is correct here and only here: the signature covered
      // the encoded form of exactly that document.
      verify: (config) => {
        const signature = singleValued(query, 'Signature');
        const sigAlg = singleValued(query, 'SigAlg');
        if (signature === undefined || sigAlg === undefined) return null;
        const ok = verifyRedirectSignature({
          rawQuery: signedRedirectQuery(request.raw.url ?? '', 'SAMLRequest'),
          signature,
          sigAlg,
          certificates: config.spCertificates,
        });
        return ok ? '' : null;
      },
    });
  });

  /**
   * Where the login and MFA screens return to. The handle names a parked
   * request; everything else about the flow is read off that row.
   *
   * The handle is not a credential on its own — see `SAML_BINDING_COOKIE`. It
   * is spendable only by the browser that parked it, which is what keeps this
   * URL from being a login-CSRF gadget anyone can mint for any registered
   * service provider.
   */
  app.get('/continue', rateLimited, async (request, reply) => {
    const { tenant, identity } = await samlContext(request, options);
    const handle = (request.query as Record<string, string | undefined>).handle;
    if (typeof handle !== 'string') {
      throw new ProblemError(400, 'saml-bad-request', 'No handle');
    }
    // The binding cookie, or null. A handle whose row was parked by a
    // different browser resolves to nothing here and is indistinguishable from
    // an expired one, so the response confirms nothing to whoever sent it.
    const presented = request.cookies[SAML_BINDING_COOKIE] ?? null;
    const parked = await findParkedAuthnRequest(request.tenantId, handle, presented);
    if (!parked) {
      throw new ProblemError(410, 'saml-request-expired', 'That sign-in request has expired');
    }
    const config = await request.db((tx) =>
      findSamlConfigForApplication(tx, parked.applicationId),
    );
    if (!config) throw new ProblemError(409, 'saml-not-configured', 'Not configured');
    return completeSso(request, reply, { tenant, identity, config, parked });
  });

  /**
   * WS-Federation, passive requestor profile.
   *
   * Lives under `/saml` because it IS the SAML machinery: the realm is the SP
   * entity ID, `wreply` is checked against the same registered ACS URLs, the
   * token is the same signed assertion, and the sign-in it produces goes
   * through the same `authorize()`. WS-Fed names no well-known path, so the
   * relying party is configured with whatever URL the console shows it.
   *
   * The parked row is created with `protocol: 'wsfed'`, so the rest of the
   * flow — assignment, policy, factors, claims — is the SP-initiated SAML path
   * unchanged, and only the delivery at the end differs.
   */
  app.get('/wsfed', rateLimited, async (request, reply) => {
    const { tenant, identity } = await samlContext(request, options);
    const wsfed = parsePassiveRequest(request.query as Record<string, unknown>);

    // Sign-out first: it needs no realm and no application.
    if (wsfed.action === WSFED_SIGN_OUT || wsfed.action === WSFED_SIGN_OUT_CLEANUP) {
      /*
       * The session is ended HERE, before anything is decided about where to
       * send the browser. A `wsignout1.0` that redirected without ending it
       * would be a sign-out link that signs nobody out — the relying party
       * would clear its own cookie, the user would see a signed-out page, and
       * the next visit to any application would let them straight back in.
       *
       * Ending it is safe to do unauthenticated in a way that ending a SAML
       * session on a guessed NameID is not: this only ever ends the session
       * belonging to the cookie the caller already holds. The worst a forged
       * link achieves is signing its own clicker out.
       */
      const token = request.cookies[SESSION_COOKIE];
      if (token) {
        await request.db((tx) => revokeSession(tx, token));
        reply.clearCookie(SESSION_COOKIE, { path: '/' });
      }

      // `wreply` on a sign-out is a redirect target, so it is checked exactly
      // as hard as one on a sign-in. Unregistered, or absent, and the browser
      // lands on Syntra's own page — an unchecked one here is an open redirect
      // reachable without any session at all.
      let destination = '/logged-out';
      if (wsfed.reply !== null && wsfed.realm !== null) {
        const config = await request.db((tx) => findSamlConfigByEntityId(tx, wsfed.realm!));
        if (config?.wsFedEnabled && resolveAcsUrl(config, wsfed.reply) !== null) {
          destination = wsfed.reply;
        }
      }
      return reply.redirect(destination, 302);
    }

    if (wsfed.action !== WSFED_SIGN_IN) {
      throw new ProblemError(
        400, 'wsfed-bad-request',
        `This endpoint answers wa=${WSFED_SIGN_IN} and wa=${WSFED_SIGN_OUT}.`,
      );
    }
    if (wsfed.realm === null) {
      throw new ProblemError(400, 'wsfed-bad-request', 'No wtrealm');
    }

    const config = await request.db((tx) => findSamlConfigByEntityId(tx, wsfed.realm!));
    // One refusal for "no such realm" and for "that realm has WS-Fed off", so
    // an unauthenticated caller cannot enumerate which realms are registered.
    if (!config || !config.wsFedEnabled) {
      throw new ProblemError(404, 'wsfed-unknown-realm', 'Unknown realm');
    }

    /*
     * Encryption is refused rather than skipped.
     *
     * An application asking for encrypted assertions asked for a property of
     * every assertion it receives, and WS-Fed has no envelope for an
     * EncryptedAssertion that relying parties agree on. Issuing an unencrypted
     * one would quietly hand out the plaintext the administrator specifically
     * turned that switch on to prevent — so this says no, at the point where
     * somebody can act on it.
     */
    if (config.encryptAssertions) {
      throw new ProblemError(
        409, 'wsfed-encryption-unsupported',
        'WS-Federation cannot carry encrypted assertions',
        'Turn encryption off for this application, or use SAML.',
      );
    }

    const acsUrl = resolveAcsUrl(config, wsfed.reply);
    if (acsUrl === null) {
      throw new ProblemError(
        400, 'wsfed-reply-not-allowed',
        wsfed.reply === null
          ? 'This application has no default reply URL registered'
          : 'That reply URL is not registered for this application',
      );
    }

    const parked = await parkAuthnRequest(request.tenantId, {
      applicationId: config.applicationId,
      // No request id: WS-Fed has nothing an assertion echoes back, which is
      // why `wctx` exists and why it is the relying party's own correlation.
      requestId: null,
      acsUrl,
      relayState: wsfed.context,
      protocol: 'wsfed',
      // `wfresh=0` is the relying party asking for a fresh authentication now.
      // Any other value is a maximum age this does not yet honour, and
      // treating "at most 30 minutes old" as "re-authenticate" would prompt
      // people who did not need to be prompted.
      forceAuthn: wsfed.freshnessMinutes === 0,
      browserBinding: bindBrowser(request, reply),
    });

    return completeSso(request, reply, { tenant, identity, config, parked });
  });

  /**
   * Identity-provider-initiated sign-on.
   *
   * There is no AuthnRequest, so there is no InResponseTo and nothing for the
   * service provider to correlate against. That is exactly why it is off by
   * default per application (`allowIdpInitiated`): an unsolicited response is
   * an assertion the SP cannot tie to a request its own user started, which is
   * the login-CSRF shape SAML's own security considerations warn about. A
   * tenant that needs it turns it on for the applications that support it.
   *
   * The parked row is created here with `requestId: null`, so the rest of the
   * flow — assignment check, authorize(), assertion — is byte-for-byte the
   * SP-initiated path.
   */
  app.get('/start/:applicationId', rateLimited, async (request, reply) => {
    const { tenant, identity } = await samlContext(request, options);
    const { id: applicationId } = idParam.parse({ id: (request.params as { applicationId: string }).applicationId });

    const config = await request.db((tx) => findSamlConfigForApplication(tx, applicationId));
    if (!config) throw new ProblemError(404, 'saml-unknown-sp', 'Not a SAML application');
    if (!config.allowIdpInitiated) {
      throw new ProblemError(
        409, 'saml-idp-initiated-disabled',
        'IdP-initiated sign-in is off for this application',
      );
    }

    const acsUrl = resolveAcsUrl(config, null);
    if (acsUrl === null) {
      throw new ProblemError(409, 'saml-no-acs', 'This application has no assertion consumer service URL');
    }

    // A single cast, narrowed through that same reference: re-casting the
    // same property access twice (once to check, once to read) defeats
    // control-flow narrowing under `noUncheckedIndexedAccess`, and the read
    // comes back typed `string | undefined`, not the narrowed `string`.
    const startQuery = request.query as Record<string, string | undefined>;
    const relayState = typeof startQuery.RelayState === 'string' ? startQuery.RelayState : null;

    const parked = await parkAuthnRequest(request.tenantId, {
      applicationId,
      requestId: null,
      acsUrl,
      relayState,
      protocol: 'saml',
      forceAuthn: false,
      browserBinding: bindBrowser(request, reply),
    });
    return completeSso(request, reply, { tenant, identity, config, parked });
  });

  /**
   * The only place a SAML assertion is issued, and it issues one only from an
   * `allow`.
   *
   * Everything protocol-specific happened before this point; from here the
   * flow is the same decision every other entry point makes. There is no path
   * to `buildSignedResponse` that does not pass through `authorize()`, which
   * is spec section 7's requirement made structural.
   */
  async function completeSso(
    request: FastifyRequest,
    reply: FastifyReply,
    ctx: {
      tenant: { primaryDomain: string | null };
      identity: ReturnType<typeof tenantProtocolIdentity>;
      config: SamlConfigRecord;
      parked: ParkedAuthnRequest;
    },
  ) {
    const token = request.cookies[SESSION_COOKIE];
    const session = token ? await request.db((tx) => resolveSession(tx, token)) : null;

    // No Syntra session yet, or the service provider demanded a fresh
    // authentication this session is not an answer to.
    //
    // `forceAuthn` on its own is NOT the condition, and that distinction is
    // the whole of this fix. Nothing clears the flag -- the parked row is read
    // back unchanged, and `consumeParkedAuthnRequest` only stamps `consumedAt`
    // and runs after this point -- so redirecting on the flag alone sent the
    // user to `/login`, which sent them back to `/saml/continue`, which
    // redirected again. The browser looped, minting a fresh session each
    // round, until the row expired at ten minutes with a 410, and no assertion
    // was ever issued to any service provider that asks for ForceAuthn.
    //
    // A session minted AFTER the request was parked is the fresh
    // authentication the service provider asked for, and it is the only thing
    // that is. Comparing timestamps rather than marking the row also means two
    // tabs mid-sign-in cannot satisfy each other's demand: each request is
    // measured against the session as it stood when that request arrived.
    const staleForForceAuthn =
      session !== null &&
      ctx.parked.forceAuthn &&
      session.createdAt.getTime() <= ctx.parked.createdAt.getTime();

    if (!session || staleForForceAuthn) {
      const next = encodeURIComponent(`/saml/continue?handle=${ctx.parked.handle}`);
      return reply.redirect(`/login?next=${next}`, 302);
    }

    const assigned = await request.db((tx) =>
      isApplicationAssigned(tx, session.userId, ctx.parked.applicationId),
    );
    if (!assigned) {
      throw new ProblemError(403, 'not-assigned', 'Not available to you');
    }

    const decision = await authorize(request.tenantId, {
      kind: 'primary',
      // The session id only. `authorize()` reads the factor that established
      // the session off the row itself, so a launch that came back as a
      // challenge and was answered does not challenge again forever.
      principal: { kind: 'session', userId: session.userId, sessionId: session.sessionId },
      applicationId: ctx.parked.applicationId,
      sourceIp: request.ip,
      client: clientFacts(request),
      relyingParty: tenantRelyingParty(ctx.tenant, options.publicUrl),
      // Entering an application never elevates.
      scope: 'portal',
    });

    if (decision.status === 'deny') {
      throw new ProblemError(403, 'not-assigned', 'Not available to you');
    }

    if (
      decision.status === 'challenge' ||
      decision.status === 'enrol' ||
      decision.status === 'renew'
    ) {
      // The MFA screen answers the attempt and returns to /saml/continue,
      // where this function runs again and re-evaluates policy. The renewal
      // screen does the same, so an expired password is changed before any
      // assertion is signed.
      return challengeRedirect(
        reply,
        decision,
        `/saml/continue?handle=${ctx.parked.handle}`,
      );
    }

    // Spend the parked request before anything is signed. A second concurrent
    // completion loses the update and gets a 410 rather than a second
    // assertion for the same request id.
    if (!(await consumeParkedAuthnRequest(request.tenantId, ctx.parked.id))) {
      throw new ProblemError(
        410, 'saml-request-expired', 'That sign-in request has already been used',
      );
    }

    const now = new Date();
    const sessionIndex = `_${randomUUID()}`;

    const { facts, mappings } = await request.db(async (tx) => ({
      facts: await collectSubjectFacts(tx, decision.userId, now),
      mappings: await listClaimMappings(tx, ctx.parked.applicationId, 'saml'),
    }));
    const claims = resolveClaims(mappings, facts, 'saml');

    // The NameID: a mapped claim if the tenant named one, otherwise the
    // account's email. A mapped claim that resolved to nothing is a
    // configuration error the service provider cannot recover from, so it is
    // refused here rather than sent as an empty NameID.
    const nameId =
      ctx.config.nameIdClaim === null
        ? facts.user.email
        : (claims.find((c) => c.name === ctx.config.nameIdClaim)?.values[0] ?? null);
    if (!nameId) {
      throw new ProblemError(
        409, 'saml-no-name-id',
        `This account has no "${ctx.config.nameIdClaim ?? 'email'}" value, which this application needs.`,
      );
    }

    // Key material is loaded outside any transaction, and signing happens
    // outside one too.
    const key = await loadActiveKey(
      request.tenantId,
      options.keyProvider,
      'saml',
    );
    if (!key?.certificate) {
      throw new ProblemError(409, 'saml-no-key', 'This organization has no SAML signing key yet');
    }

    // Named once and used by whichever builder the protocol calls for. The
    // two share every field: an assertion that differed between SAML and
    // WS-Fed would be two audiences, two lifetimes and two authentication
    // contexts the day somebody corrected one of them.
    const assertionInput = {
        idpEntityId: ctx.identity.entityId,
        spEntityId: ctx.config.spEntityId,
        acsUrl: ctx.parked.acsUrl,
        nameId,
        nameIdFormat: ctx.config.nameIdFormat,
        sessionIndex,
        inResponseTo: ctx.parked.requestId,
        attributes: claims.map((c) => ({
          name: c.name, nameFormat: c.nameFormat, values: c.values,
        })),
        lifetimeMs: ctx.config.assertionLifetimeMs,
        authnInstant: now,
        authnContextClassRef:
          AUTHN_CONTEXT[decision.satisfiedFactor ?? ''] ?? DEFAULT_AUTHN_CONTEXT,
        now,
    };
    const signingKey = {
      privateKeyPem: key.privateKeyPem,
      certificatePem: key.certificate,
    };
    const xml =
      ctx.parked.protocol === 'wsfed'
        ? // The bare assertion. WS-Fed carries it in a
          // RequestSecurityTokenResponse, and recovering it by slicing a
          // Response apart would be string surgery on a signed document.
          buildSignedAssertion(assertionInput, signingKey)
        : buildSignedResponse(assertionInput, signingKey);

    // Encryption happens BEFORE anything is recorded. It can fail — 409 when
    // the application asks for encrypted assertions and has no certificate
    // registered, or a 500 out of the cipher — and with the order the other
    // way round the audit log said an assertion was issued and an SSO session
    // was open while the service provider received nothing at all. An audit
    // trail that records deliveries that did not happen is worse than one that
    // is merely incomplete, because it is the record a later investigation
    // trusts. Outside every transaction, as before: RSA plus AES over the
    // whole assertion.
    let deliverable = xml;
    // A WS-Fed row reaching this with encryption on means the setting was
    // changed while somebody was mid-sign-in. Refused on the same terms the
    // `/wsfed` handler refuses it: WS-Fed has no envelope for an
    // EncryptedAssertion that relying parties agree on, and issuing the
    // plaintext instead would hand out exactly what the switch prevents.
    if (ctx.config.encryptAssertions && ctx.parked.protocol === 'wsfed') {
      throw new ProblemError(
        409, 'wsfed-encryption-unsupported',
        'WS-Federation cannot carry encrypted assertions',
      );
    }
    if (ctx.config.encryptAssertions) {
      if (!ctx.config.encryptionCertificate) {
        throw new ProblemError(
          409, 'saml-no-encryption-certificate',
          'No encryption certificate registered',
        );
      }
      const assertion = xml.slice(
        xml.indexOf('<saml:Assertion'),
        xml.lastIndexOf('</saml:Assertion>') + '</saml:Assertion>'.length,
      );
      const encrypted = await encryptAssertion(assertion, ctx.config.encryptionCertificate);
      deliverable = xml.replace(assertion, encrypted);
    }
    // Last, over the bytes that are delivered: an encrypted Assertion is not
    // the one that was built.
    if (ctx.config.signResponse && ctx.parked.protocol !== 'wsfed') {
      deliverable = signResponseDocument(deliverable, signingKey);
    }

    await request.db(async (tx) => {
      await startSamlSsoSession(tx, {
        sessionId: session.sessionId,
        applicationId: ctx.parked.applicationId,
        nameId,
        sessionIndex,
      });
      await recordEvent(tx, {
        actorUserId: decision.userId,
        action:
          ctx.parked.protocol === 'wsfed'
            ? 'wsfed.token_issued'
            : 'saml.assertion_issued',
        targetType: 'Application',
        targetId: ctx.parked.applicationId,
        outcome: 'success',
        sourceIp: request.ip,
        payload: {
          spEntityId: ctx.config.spEntityId,
          acsUrl: ctx.parked.acsUrl,
          protocol: ctx.parked.protocol,
          inResponseTo: ctx.parked.requestId,
          satisfiedFactor: decision.satisfiedFactor,
          encrypted: ctx.config.encryptAssertions,
        },
      });
    });

    // The two protocols diverge only here, at delivery. Everything above —
    // the assignment check, `authorize()`, the claims, the signature — is one
    // path, which is what keeps a WS-Fed sign-in from being a second, weaker
    // way into the same application.
    if (ctx.parked.protocol === 'wsfed') {
      return reply
        .type('text/html; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(
          passiveResponseForm({
            reply: ctx.parked.acsUrl,
            result: buildRstr({
              assertion: xml,
              realm: ctx.config.spEntityId,
              notBefore: new Date(now.getTime() - 60_000),
              notOnOrAfter: new Date(now.getTime() + ctx.config.assertionLifetimeMs),
            }),
            // `wctx` travels in the same column `RelayState` does. Echoed
            // verbatim and never interpreted — the destination came from
            // `wreply` checked against the registered URLs.
            context: ctx.parked.relayState,
          }),
        );
    }

    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(postBindingForm({
        acsUrl: ctx.parked.acsUrl,
        samlResponse: deliverable,
        relayState: ctx.parked.relayState,
      }));
  }

  /**
   * The key every logout message is signed with: the tenant's SAML key, the
   * one assertions are signed with. Loaded outside any transaction.
   */
  const logoutSigningKey = async (
    request: FastifyRequest,
  ): Promise<SigningMaterial | null> => {
    const key = await loadActiveKey(request.tenantId, options.keyProvider, 'saml');
    return key?.certificate
      ? { privateKeyPem: key.privateKeyPem, certificatePem: key.certificate }
      : null;
  };

  /**
   * Answers the service provider whose LogoutRequest started this, with a
   * signed LogoutResponse on the binding it registered: an enveloped
   * signature for HTTP-POST, the query-string signature for HTTP-Redirect.
   *
   * `notSignedOut` names the applications this sign-out did not reach. Then
   * the status carries PartialLogout and the browser stops on a page that
   * names them, with a Continue button, rather than passing straight through.
   */
  const answerLogoutRequest = (
    reply: FastifyReply,
    input: {
      identity: ReturnType<typeof tenantProtocolIdentity>;
      config: SamlConfigRecord;
      inResponseTo: string;
      relayState: string | null;
      signing: SigningMaterial | null;
      notSignedOut: string[];
    },
  ) => {
    const destination = input.config.sloUrl;
    if (!destination || input.signing === null) {
      // Nowhere to answer, or nothing to sign the answer with. The session is
      // still gone, which is the part that matters.
      return input.notSignedOut.length > 0
        ? reply
            .type('text/html; charset=utf-8')
            .header('cache-control', 'no-store')
            .send(signedOutPage(input.notSignedOut))
        : reply.redirect('/logged-out', 302);
    }

    const response = buildLogoutResponse({
      idpEntityId: input.identity.entityId,
      destination,
      inResponseTo: input.inResponseTo,
      // Success either way: after this request there is no live SSO session
      // for this index, which is what the service provider asked for. An
      // index already ended, or whose row retention removed, is not an error.
      success: true,
      partial: input.notSignedOut.length > 0,
      now: new Date(),
    });
    const notice =
      input.notSignedOut.length > 0 ? notSignedOutNotice(input.notSignedOut) : undefined;

    // The binding the service provider registered. The response is small
    // enough for a URL, so unlike the sign-on Response -- where SAML 2.0
    // Profiles section 4.1.2 forbids HTTP-Redirect outright because an
    // assertion does not fit in one -- both bindings are real here.
    if (input.config.sloBinding === 'HTTP-Redirect') {
      const url = redirectBindingUrl({
        destination,
        field: 'SAMLResponse',
        xml: response,
        relayState: input.relayState,
        signing: input.signing,
      });
      if (notice === undefined) return reply.redirect(url, 302);
      return reply
        .type('text/html; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(
          `<!doctype html><html><head><meta charset="utf-8"><title>Signed out</title></head><body>` +
            `${notice}<p><a href="${xmlText(url)}">Continue</a></p></body></html>`,
        );
    }

    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(
        logoutPostForm({
          destination,
          field: 'SAMLResponse',
          xml: signLogoutMessage(response, input.signing),
          relayState: input.relayState,
          ...(notice === undefined ? {} : { notice }),
        }),
      );
  };

  /**
   * A LogoutResponse from a service provider this browser's sign-out sent a
   * LogoutRequest to.
   *
   * It counts only when it answers a request that is still open (InResponseTo
   * names exactly one front-channel delivery), that request belongs to a
   * sign-out this browser started (the binding cookie), it comes from that
   * service provider (Issuer), to this endpoint (Destination, when given),
   * and says Success. Its signature is checked on the same terms as a
   * LogoutRequest's: required when the application requires signed requests,
   * and never ignored when present and a certificate is registered. A
   * response that fails any of these is recorded as a failed delivery and the
   * sign-out moves on; it never ends or keeps anything at Syntra.
   */
  const handleLogoutResponse = async (
    request: FastifyRequest,
    reply: FastifyReply,
    binding: 'HTTP-Redirect' | 'HTTP-POST',
    encoded: string,
    identity: ReturnType<typeof tenantProtocolIdentity>,
  ) => {
    const xml = readSamlInput('SAMLResponse', () =>
      binding === 'HTTP-POST' ? decodePostMessage(encoded) : decodeRedirectMessage(encoded),
    );
    const unverified = readSamlInput('LogoutResponse', () => parseLogoutResponse(xml));
    const digest = presentedBinding(request);

    const found = await request.db(async (tx) => {
      const delivery = await findFrontChannelDelivery(tx, unverified.inResponseTo);
      if (!delivery?.chainId || !delivery.samlConfig) return null;
      const chain = await findSamlLogoutChain(tx, delivery.chainId, digest);
      if (!chain || chain.finishedAt !== null) return null;
      const config = await findSamlConfigForApplication(tx, delivery.samlConfig.applicationId);
      return config ? { delivery, chain, config } : null;
    });
    // Nothing this browser is waiting for: the answer to a request that was
    // never sent, already answered, or sent in somebody else's sign-out.
    if (!found) return reply.redirect('/logged-out', 302);

    const { delivery, chain, config } = found;
    const verdict = ((): string | null => {
      const certificates = config.spCertificates;
      const presented =
        binding === 'HTTP-POST'
          ? readSamlInput('SAMLResponse', () => hasEnvelopedSignature(xml))
          : singleValued(request.query as Record<string, unknown>, 'Signature') !== undefined;
      let trusted = unverified;
      if (config.wantAuthnRequestsSigned && certificates.length === 0) {
        return 'LogoutResponse not checked: no signing certificate is registered.';
      }
      if ((config.wantAuthnRequestsSigned || presented) && certificates.length > 0) {
        if (binding === 'HTTP-POST') {
          let signed: string | null;
          try {
            signed = verifyPostSignature(xml, certificates);
          } catch {
            signed = null;
          }
          if (signed === null) return 'LogoutResponse signature does not verify.';
          // From the verified bytes only, never the document that arrived.
          try {
            trusted = parseLogoutResponse(signed);
          } catch {
            return 'LogoutResponse signature does not verify.';
          }
        } else {
          const q = request.query as Record<string, unknown>;
          const signature = singleValued(q, 'Signature');
          const sigAlg = singleValued(q, 'SigAlg');
          if (
            signature === undefined ||
            sigAlg === undefined ||
            !verifyRedirectSignature({
              rawQuery: signedRedirectQuery(request.raw.url ?? '', 'SAMLResponse'),
              signature,
              sigAlg,
              certificates,
            })
          ) {
            return 'LogoutResponse signature does not verify.';
          }
        }
      }
      if (trusted.inResponseTo !== delivery.requestId) {
        return 'LogoutResponse answers a different request (InResponseTo).';
      }
      if (trusted.issuer !== config.spEntityId) {
        return `LogoutResponse Issuer is not ${config.spEntityId}.`;
      }
      if (trusted.destination !== null && trusted.destination !== identity.sloUrl) {
        return `LogoutResponse Destination is not ${identity.sloUrl}.`;
      }
      if (trusted.status !== SAML_STATUS_SUCCESS) {
        return `Service provider answered status ${trusted.status}.`;
      }
      return null;
    })();

    await request.db((tx) =>
      recordFrontChannelAnswer(tx, {
        deliveryId: delivery.id,
        delivered: verdict === null,
        error: verdict,
        sourceIp: request.ip,
      }),
    );
    return reply.redirect(`/saml/logout/${chain.id}`, 302);
  };

  const handleSlo = async (
    request: FastifyRequest,
    reply: FastifyReply,
    binding: 'HTTP-Redirect' | 'HTTP-POST',
  ) => {
    const { identity } = await samlContext(request, options);
    const source = (binding === 'HTTP-POST' ? request.body : request.query) as
      | Record<string, unknown>
      | undefined;

    // A LogoutResponse coming back from a service provider this browser's
    // sign-out sent a LogoutRequest to.
    const encodedResponse = singleValued(source, 'SAMLResponse');
    if (encodedResponse !== undefined) {
      return handleLogoutResponse(request, reply, binding, encodedResponse, identity);
    }

    const encoded = singleValued(source, 'SAMLRequest');
    if (encoded === undefined) {
      throw new ProblemError(400, 'saml-bad-request', 'No SAMLRequest');
    }
    // Read before anything is acted on. A duplicated parameter is a refusal,
    // and refusing after the session has already been ended would leave the
    // service provider with no LogoutResponse for a logout that happened.
    const relayState = singleValued(source, 'RelayState') ?? null;
    const xml = readSamlInput('SAMLRequest', () =>
      binding === 'HTTP-POST' ? decodePostMessage(encoded) : decodeRedirectMessage(encoded),
    );
    const unverified = readSamlInput('LogoutRequest', () => parseLogoutRequest(xml));

    const config = await request.db((tx) => findSamlConfigByEntityId(tx, unverified.issuer));
    if (!config) throw new ProblemError(404, 'saml-unknown-sp', 'Unknown service provider');

    // A logout request is destructive, so it is verified on exactly the same
    // terms as an authentication request. An SP that registered certificates
    // and asked for signed requests gets its signature checked; one that did
    // not is trusted only to end its own user's session, which is what it
    // could do by other means anyway.
    //
    // A signature that IS present is checked whenever there is a certificate
    // to check it against, required or not. Ignoring a signature that does
    // not verify would accept a message somebody altered after signing.
    const signaturePresented =
      binding === 'HTTP-POST'
        ? readSamlInput('LogoutRequest', () => hasEnvelopedSignature(xml))
        : singleValued(request.query as Record<string, unknown>, 'Signature') !== undefined;
    let trusted = unverified;
    if (
      config.wantAuthnRequestsSigned ||
      (signaturePresented && config.spCertificates.length > 0)
    ) {
      // The same explicit no-certificate refusal the sign-on path gives.
      // Without it an empty trusted set falls through to the verifiers, which
      // correctly return "no" — and the administrator reads "invalid logout
      // signature" about a request that was never going to be checked against
      // anything.
      if (config.spCertificates.length === 0) {
        throw await signedRequestRefusal(request, config, {
          kind: 'no-certificate', message: 'LogoutRequest',
        });
      }
      if (binding === 'HTTP-POST') {
        const signed = readSamlInput('LogoutRequest', () =>
          verifyPostSignature(xml, config.spCertificates),
        );
        if (signed === null) {
          throw await signedRequestRefusal(request, config, {
            kind: 'bad-signature', message: 'LogoutRequest',
          });
        }
        trusted = readSamlInput('LogoutRequest', () => parseLogoutRequest(signed));
      } else {
        const rawQuery = signedRedirectQuery(request.raw.url ?? '', 'SAMLRequest');
        const q = request.query as Record<string, unknown>;
        const signature = singleValued(q, 'Signature');
        const sigAlg = singleValued(q, 'SigAlg');
        if (
          signature === undefined || sigAlg === undefined ||
          !verifyRedirectSignature({
            rawQuery, signature, sigAlg,
            certificates: config.spCertificates,
          })
        ) {
          throw await signedRequestRefusal(request, config, {
            kind: 'bad-signature', message: 'LogoutRequest',
          });
        }
      }
    }

    // End the Syntra session and every SSO session it opened. Sessions are
    // found by the session index the assertion carried, never by the NameID
    // alone — a NameID is not a secret, and ending "every session for this
    // email address" on an unauthenticated request is a denial of service any
    // registered SP could aim at any user.
    //
    // Through `endSessions`, like every other sign-out: the OIDC relying
    // parties are told, and so are the OTHER SAML service providers this
    // session signed into. The one that asked has its own SSO session ended
    // first, so it is not sent a LogoutRequest for the logout it started.
    const signing = await logoutSigningKey(request);
    const chainId = randomUUID();
    const ended = await request.db(async (tx) => {
      const row = await tx.samlSsoSession.findFirst({
        where: {
          applicationId: config.applicationId,
          sessionIndex: trusted.sessionIndex ?? '__none__',
          endedAt: null,
        },
      });
      if (!row) return null;
      // Every SSO row this session holds with the asking application, not only
      // the matched index: a second sign-in to the same application in the
      // same session must not earn it a LogoutRequest mid-logout.
      await tx.samlSsoSession.updateMany({
        where: {
          sessionId: row.sessionId,
          applicationId: config.applicationId,
          endedAt: null,
        },
        data: { endedAt: new Date() },
      });

      let front = 0;
      const session = await tx.session.findUnique({
        where: { id: row.sessionId },
        select: { userId: true },
      });
      if (session) {
        const result = await endSessions(tx, session.userId, {
          trigger: 'logout',
          actorUserId: null,
          sourceIp: request.ip,
          onlySessionId: row.sessionId,
          samlChainId: chainId,
        });
        front = result.samlLogouts.front;
        if (front > 0) {
          await createSamlLogoutChain(tx, request.tenantId, {
            id: chainId,
            userId: session.userId,
            sessionId: row.sessionId,
            browserBinding: bindBrowser(request, reply),
            initiator: {
              applicationId: config.applicationId,
              requestId: trusted.id,
              relayState,
            },
          });
        }
      } else {
        // The session row is gone; close what it opened.
        await endSsoSessions(tx, row.sessionId);
      }
      await recordEvent(tx, {
        actorUserId: null,
        action: 'saml.logout',
        targetType: 'Application',
        targetId: config.applicationId,
        outcome: 'success',
        sourceIp: request.ip,
        payload: {
          spEntityId: config.spEntityId,
          sessionIndex: trusted.sessionIndex,
          frontChannel: front,
        },
      });
      return { row, front };
    });

    // Only when a session index actually matched. Firing this unconditionally
    // signs the browser out of Syntra on any unauthenticated `/saml/slo` with
    // a `SessionIndex` nobody has ever issued — the same "a NameID is not a
    // secret" denial of service the lookup above exists to prevent, reached
    // one step later through the cookie instead of the row.
    //
    // With no match, the cookie is still cleared when the session it names is
    // already dead (revoked, expired or deleted). Retention removes the SSO
    // rows of dead sessions, so this is the logout of a session that ended
    // without a SAML logout; clearing a dead cookie signs nobody out.
    const token = request.cookies[SESSION_COOKIE];
    if (
      ended !== null ||
      (token !== undefined && !(await request.db((tx) => isSessionTokenLive(tx, token))))
    ) {
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
    }

    // Other applications to visit in the browser first. The answer to this
    // service provider is sent when the last of them is done.
    if (ended !== null && ended.front > 0) {
      return reply.redirect(`/saml/logout/${chainId}`, 302);
    }

    return answerLogoutRequest(reply, {
      identity,
      config,
      inResponseTo: trusted.id,
      relayState,
      signing,
      notSignedOut: [],
    });
  };

  app.get('/slo', rateLimited, (request, reply) => handleSlo(request, reply, 'HTTP-Redirect'));
  app.post('/slo', rateLimited, (request, reply) => handleSlo(request, reply, 'HTTP-POST'));

  /**
   * One step of a browser sign-out: send the browser to the next
   * front-channel application with a signed LogoutRequest, or, when none is
   * left, end the sign-out.
   *
   * Bounded twice: at most `SAML_FRONT_CHANNEL_MAX_HOPS` applications, and
   * `SAML_LOGOUT_CHAIN_TTL_MS` from start to finish. A browser that comes
   * back here without the previous application's LogoutResponse records that
   * application as not signed out and moves on. Where the sign-out ends with
   * applications not signed out, the last page names them.
   *
   * Only the browser that started the sign-out can drive it: the chain is
   * found through the SAML binding cookie, and any other browser gets 410.
   */
  app.get('/logout/:chainId', rateLimited, async (request, reply) => {
    const { identity } = await samlContext(request, options);
    const { id: chainId } = idParam.parse({
      id: (request.params as { chainId: string }).chainId,
    });
    const digest = presentedBinding(request);
    const signing = await logoutSigningKey(request);
    const now = new Date();

    const step = await request.db(async (tx) => {
      const chain = await findSamlLogoutChain(tx, chainId, digest);
      if (!chain) return { kind: 'gone' as const };
      // Already answered: the initiator is not sent a second LogoutResponse.
      if (chain.finishedAt !== null) return { kind: 'over' as const };

      if (chain.expiresAt > now && signing !== null) {
        // A few tries, for an application whose endpoint was removed since
        // the sign-out began: it is recorded and the next one is taken.
        for (let i = 0; i < 16; i += 1) {
          const hop = await nextFrontChannelHop(tx, chain.id, request.ip);
          if (hop === null) break;
          const config = await findSamlConfigForApplication(tx, hop.applicationId);
          if (!config?.sloUrl) {
            await recordFrontChannelAnswer(tx, {
              deliveryId: hop.deliveryId,
              delivered: false,
              error: 'Not sent: no single logout URL is configured.',
              sourceIp: request.ip,
            });
            continue;
          }
          const message = buildLogoutRequest({
            idpEntityId: identity.entityId,
            destination: config.sloUrl,
            nameId: hop.nameId,
            nameIdFormat: config.nameIdFormat,
            sessionIndex: hop.sessionIndex,
            now,
          });
          if (!(await markFrontChannelHopSent(tx, hop.deliveryId, message.id))) continue;
          return { kind: 'hop' as const, config, message, destination: config.sloUrl };
        }
      }

      const outcome = await finishSamlLogoutChain(tx, chain.id, request.ip, now);
      const names =
        outcome.notSignedOut.length === 0
          ? []
          : (
              await tx.application.findMany({
                where: { id: { in: outcome.notSignedOut } },
                select: { name: true },
                orderBy: { name: 'asc' },
              })
            ).map((a) => a.name);
      const initiator = chain.initiatorApplicationId
        ? await findSamlConfigForApplication(tx, chain.initiatorApplicationId)
        : null;
      return { kind: 'done' as const, chain, names, initiator };
    });

    if (step.kind === 'gone') {
      throw new ProblemError(410, 'saml-logout-expired', 'Sign-out expired');
    }
    if (step.kind === 'over') return reply.redirect('/logged-out', 302);

    if (step.kind === 'hop') {
      // `signing` is non-null here: a hop is only taken with a key in hand.
      const key = signing!;
      if (step.config.sloBinding === 'HTTP-Redirect') {
        return reply.header('cache-control', 'no-store').redirect(
          redirectBindingUrl({
            destination: step.destination,
            field: 'SAMLRequest',
            xml: step.message.xml,
            relayState: null,
            signing: key,
          }),
          302,
        );
      }
      return reply
        .type('text/html; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(
          logoutPostForm({
            destination: step.destination,
            field: 'SAMLRequest',
            xml: signLogoutMessage(step.message.xml, key),
            relayState: null,
          }),
        );
    }

    // Done. A sign-out a service provider started is answered to it now.
    if (step.chain.initiatorRequestId !== null && step.initiator !== null) {
      return answerLogoutRequest(reply, {
        identity,
        config: step.initiator,
        inResponseTo: step.chain.initiatorRequestId,
        relayState: step.chain.relayState,
        signing,
        notSignedOut: step.names,
      });
    }
    if (step.names.length > 0) {
      return reply
        .type('text/html; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(signedOutPage(step.names));
    }
    return reply.redirect('/login', 302);
  });
}
