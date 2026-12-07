import { z } from 'zod';
import { isProtocolEndpoint } from './protocol.js';
import { applicationSlug, isLaunchableUrl } from './access.js';

/**
 * Every URL an administrator may register as a protocol endpoint.
 *
 * `z.string().url()` accepts `javascript:`, so it is never used alone
 * anywhere in this codebase. `isProtocolEndpoint` additionally refuses a
 * fragment and embedded credentials, both of which make an exact-match
 * allowlist ambiguous.
 */
const endpoint = z
  .string()
  .max(2048)
  .refine(isProtocolEndpoint, { message: 'Must be an http or https URL with no fragment' });

const pemCertificate = z
  .string()
  .max(16384)
  .refine((v) => v.includes('-----BEGIN CERTIFICATE-----'), {
    message: 'Must be a PEM certificate',
  });

const binding = z.enum(['HTTP-POST', 'HTTP-Redirect']);

export const samlConfigRequest = z
  .object({
    spEntityId: z.string().min(1).max(1024),
    // At least one, because an empty allowlist is a configuration that fails
    // every login later at a point nobody connects back to this form.
    acsUrls: z.array(endpoint).min(1).max(16),
    defaultAcsUrl: endpoint.nullable().default(null),
    /**
     * Settable, and only to HTTP-POST.
     *
     * SAML 2.0 Profiles section 4.1.2 forbids HTTP-Redirect for the Web SSO
     * `<Response>` outright: the assertion does not fit in a URL that user
     * agents will carry. So there is no second value for this to hold, and a
     * field that accepted one and was answered with a POST anyway would be the
     * "stored setting that does nothing" shape this project has now hit three
     * times. `sloBinding` below is a real choice and is honoured; this is not.
     */
    acsBinding: z.literal('HTTP-POST').default('HTTP-POST'),
    nameIdFormat: z
      .string()
      .max(256)
      .default('urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'),
    nameIdClaim: z.string().max(128).nullable().default(null),
    spCertificates: z.array(pemCertificate).max(8).default([]),
    /**
     * Defaults to TRUE, and the default is the whole point of ruling A2-10.
     *
     * The plan drafted this as `.default(false)`, which was written before
     * that ruling landed. It would have been inert-looking and fatal: this
     * schema fills the field in before `upsertSamlConfig` ever sees it, so the
     * service's `?? REQUIRE_SIGNED_AUTHN_REQUESTS_BY_DEFAULT` would never once
     * be consulted from the console, and the column default would never be
     * consulted either because the upsert writes every column explicitly.
     * Every service provider registered through the API would have accepted
     * unsigned AuthnRequests — the exact shape of the "a security default can
     * be inert" defect that ruling was made about.
     */
    wantAuthnRequestsSigned: z.boolean().default(true),
    encryptAssertions: z.boolean().default(false),
    /**
     * Sign the whole Response too, not only the Assertion inside it. Off by
     * default; Mattermost needs it.
     */
    signResponse: z.boolean().default(false),
    encryptionCertificate: pemCertificate.nullable().default(null),
    sloUrl: endpoint.nullable().default(null),
    /**
     * How a LogoutResponse is delivered. Both bindings are honoured: a logout
     * message is small enough for a URL, unlike an assertion.
     */
    sloBinding: binding.default('HTTP-POST'),
    /**
     * The service provider's SOAP single logout endpoint. When set, a logout
     * that started elsewhere is posted there from the delivery queue, and no
     * browser is needed. Optional: left out, an update keeps what is stored.
     */
    sloSoapUrl: endpoint.nullable().optional(),
    /**
     * Whether a logout that started at Syntra or at another application is
     * sent on to this one. Acts only when `sloSoapUrl` or `sloUrl` is set.
     * Optional: left out, an update keeps what is stored (true for a new one).
     */
    sloPropagate: z.boolean().optional(),
    allowIdpInitiated: z.boolean().default(false),
    /**
     * Whether this application may also sign in over WS-Federation.
     *
     * Defaults to false, which is what a body that omits it means. WS-Fed
     * carries no request signature, so a dropped field must close the door
     * rather than open one.
     */
    wsFedEnabled: z.boolean().default(false),
    assertionLifetimeMs: z.number().int().min(60_000).max(3_600_000).default(300_000),
  })
  .refine((v) => v.defaultAcsUrl === null || v.acsUrls.includes(v.defaultAcsUrl), {
    message: 'The default ACS URL must be one of the registered ones',
    path: ['defaultAcsUrl'],
  })
  .refine((v) => !v.wantAuthnRequestsSigned || v.spCertificates.length > 0, {
    message:
      'Requiring signed requests needs at least one certificate to check them against. Register the service provider’s signing certificate, or set wantAuthnRequestsSigned to false for this application.',
    path: ['spCertificates'],
  })
  .refine((v) => !v.encryptAssertions || v.encryptionCertificate !== null, {
    message: 'Encrypting assertions needs a certificate to encrypt to',
    path: ['encryptionCertificate'],
  });
export type SamlConfigRequest = z.input<typeof samlConfigRequest>;

/** The scopes a user token carries, which a machine token may never request. */
const USER_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const;

export const oidcClientRequest = z
  .object({
    clientId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._~-]+$/),
    redirectUris: z.array(endpoint).max(16).default([]),
    postLogoutRedirectUris: z.array(endpoint).max(16).default([]),
    /**
     * Where a logout token is POSTed when a session this client's user holds
     * ends. Null, and defaulted to null, so a client is told only when
     * somebody says to tell it.
     *
     * The same `endpoint` check every other administrator-supplied protocol
     * URL gets, and no more: the address itself is checked at DIAL time by
     * `guardedFetch`, which resolves the name, classifies what it answers with
     * and pins the socket to that address. Refusing a private address here
     * instead would be both weaker -- a name can resolve differently by the
     * time the socket opens -- and wrong for the on-prem installations where a
     * relying party legitimately lives on a private network.
     */
    backchannelLogoutUri: endpoint.nullable().default(null),
    /**
     * Whether the logout token must carry `sid`. Per the specification, a
     * client that registers for it and receives a token without one must
     * reject that token.
     */
    backchannelLogoutSessionRequired: z.boolean().default(false),
    // `client_credentials` is deliberately absent from this enum. It is the one
    // grant that issues a token with no `authorize()` decision behind it, so it
    // is turned on by its own field below rather than by adding a string to an
    // array — see ruling A2-5 and Task 13.
    grantTypes: z
      .array(z.enum(['authorization_code', 'refresh_token']))
      .max(2)
      .default(['authorization_code', 'refresh_token']),
    clientCredentialsEnabled: z.boolean().default(false),
    /**
     * The device authorization grant (RFC 8628), for a CLI, a TV or another
     * client with no browser of its own. Its own field and default false for
     * the reason `clientCredentialsEnabled` is: turning it on is one decision
     * about one client. Every approval still goes through `authorize()` for
     * the person who types the code.
     */
    deviceGrantEnabled: z.boolean().default(false),
    scopes: z.array(z.string().max(64)).max(32).default(['openid', 'profile', 'email']),
    // Settable but not to false: spec section 7 asks for the code flow with
    // PKCE without qualification, and a client registered without it is a
    // client the provider would then have to accept without it.
    requirePkce: z.literal(true).default(true),
    tokenEndpointAuthMethod: z
      .enum(['client_secret_basic', 'client_secret_post', 'none'])
      .default('client_secret_basic'),
    idTokenSignedResponseAlg: z.literal('RS256').default('RS256'),
    /**
     * How long this client's access tokens live, in seconds. Also the lifetime
     * of a client-credentials token, which has no separate setting.
     */
    accessTokenTtlSeconds: z.number().int().min(60).max(86_400).default(3600),
    /**
     * How long this client's refresh tokens live, in seconds.
     *
     * **`0` means this client is issued no refresh tokens at all.** The
     * `refresh_token` grant is withheld from its registration, so the
     * authorization code exchange mints none and the refresh grant itself is
     * refused — which also stops a token issued before the setting changed
     * from rotating on forever. `min(0)` was already here and an administrator
     * would reasonably read it that way; until this was implemented they were
     * answered 200, saw `0` echoed back by `GET`, and got fourteen-day
     * rotating refresh tokens.
     *
     * A client that should have refresh tokens for a shorter time gets a
     * smaller positive number; there is no "unset".
     */
    refreshTokenTtlSeconds: z.number().int().min(0).max(7_776_000).default(1_209_600),
    /**
     * Whether to mint a fresh secret.
     *
     * A boolean, not the secret itself. The plan's interface summary had this
     * as `clientSecret?: string`, which is a materially different security
     * posture: a caller-supplied secret is one an administrator can choose
     * badly, paste from a ticket, or reuse across clients, and it would arrive
     * in a request body that is logged wherever request bodies are logged.
     * The service mints 256 bits from `randomBytes` and returns them exactly
     * once. The code is what exists, and it is the safer of the two.
     */
    rotateSecret: z.boolean().default(false),
  })
  .refine(
    // A device-only client (a CLI) has no redirect URI and so no
    // authorization code grant; the device grant is its one way in.
    (v) => v.clientCredentialsEnabled || v.deviceGrantEnabled || v.grantTypes.length > 0,
    {
      message: 'A client needs at least one grant',
      path: ['grantTypes'],
    },
  )
  .refine(
    // A machine client's tokens carry no person and none of the user scopes;
    // a device sign-in issues exactly a person's token. One client cannot be
    // both.
    (v) => !(v.clientCredentialsEnabled && v.deviceGrantEnabled),
    {
      message: 'A machine client cannot use the device grant',
      path: ['deviceGrantEnabled'],
    },
  )
  .refine((v) => !v.grantTypes.includes('authorization_code') || v.redirectUris.length > 0, {
    message: 'A client using the authorization code flow needs a redirect URI',
    path: ['redirectUris'],
  })
  .refine(
    // A2-5 condition 3, at write time as well as at the token endpoint. A
    // machine token carrying `openid` would be presentable wherever a user
    // token is accepted, and the exemption would stop being bounded.
    (v) => !v.clientCredentialsEnabled || !v.scopes.some((s) => USER_SCOPES.includes(s as never)),
    {
      message: `A client credentials client may not be registered for ${USER_SCOPES.join(
        ', ',
      )} — that token must not be usable where a user token is`,
      path: ['scopes'],
    },
  )
  .refine((v) => !v.clientCredentialsEnabled || v.scopes.length > 0, {
    message: 'A client credentials client needs at least one scope of its own',
    path: ['scopes'],
  })
  .refine(
    // RFC 6749 section 4.4: the client credentials grant is for confidential
    // clients. Ruling A2-5 accepts the chokepoint exemption on the stated
    // ground that "the control there is the client secret" -- and a client
    // registered with `none` presents no secret, so the only thing left
    // between an anonymous caller and a bearer token is knowledge of a client
    // id. `oidc-provider` accepts the combination without complaint, so this
    // is the layer that has to refuse it, and it is refused at registration as
    // well as at the token endpoint for the same reason condition 3 is: an
    // administrator who cannot save it never has to be told later.
    (v) => !v.clientCredentialsEnabled || v.tokenEndpointAuthMethod !== 'none',
    {
      message:
        'A client credentials client must authenticate with a secret — ' +
        'a token issued to a caller that proved nothing has no control on it at all',
      path: ['tokenEndpointAuthMethod'],
    },
  );
export type OidcClientRequest = z.input<typeof oidcClientRequest>;

export const claimMappingRequest = z
  .object({
    protocol: z.enum(['saml', 'oidc']),
    claimName: z.string().min(1).max(128),
    nameFormat: z
      .string()
      .max(256)
      .default('urn:oasis:names:tc:SAML:2.0:attrname-format:basic'),
    sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
    sourceField: z.string().max(128).nullable().default(null),
    contractStrategy: z.enum(['primary', 'lowestSequence']).default('primary'),
    literalValue: z.string().max(1024).nullable().default(null),
    releaseScope: z.string().max(64).nullable().default(null),
    multiValued: z.boolean().default(false),
  })
  .refine((v) => v.sourceKind === 'literal' || v.sourceKind === 'groups' || v.sourceField !== null, {
    message: 'This source needs a field name',
    path: ['sourceField'],
  })
  .refine((v) => v.sourceKind !== 'literal' || v.literalValue !== null, {
    message: 'A literal mapping needs a value',
    path: ['literalValue'],
  });
export type ClaimMappingRequest = z.input<typeof claimMappingRequest>;

export const upstreamIdpRequest = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]*$/),
    name: z.string().min(1).max(128),
    protocol: z.enum(['saml', 'oidc']),
    enabled: z.boolean().default(true),
    issuerUrl: endpoint.nullable().default(null),
    clientId: z.string().max(256).nullable().default(null),
    clientSecret: z.string().min(1).max(1024).optional(),
    scopes: z.array(z.string().max(64)).max(32).default(['openid', 'profile', 'email']),
    idpEntityId: z.string().max(1024).nullable().default(null),
    ssoUrl: endpoint.nullable().default(null),
    idpSloUrl: endpoint.nullable().default(null),
    ssoBinding: z.enum(['HTTP-Redirect', 'HTTP-POST']).default('HTTP-Redirect'),
    idpCertificates: z.array(pemCertificate).max(8).default([]),
    wantAssertionsSigned: z.boolean().default(true),
    loginAttribute: z.string().max(128).default('preferred_username'),
    emailAttribute: z.string().max(128).default('email'),
    displayNameAttribute: z.string().max(128).default('name'),
    groupsAttribute: z.string().max(128).nullable().default(null),
    // FALSE. Just-in-time accounts change who can sign in, so a provider
    // creates none until an administrator says it may, and then only for an
    // email address in a verified domain of the tenant.
    createUsers: z.boolean().default(false),
    // FALSE. Adopting an existing account hands over whatever that account
    // already holds.
    allowLoginAdoption: z.boolean().default(false),
    refreshOnLogin: z.boolean().default(true),
    defaultOrgUnitId: z.string().uuid().nullable().default(null),
  })
  .refine((v) => v.protocol !== 'oidc' || (v.issuerUrl !== null && v.clientId !== null), {
    message: 'An OIDC upstream needs an issuer URL and a client id',
    path: ['issuerUrl'],
  })
  .refine((v) => v.protocol !== 'saml' || v.ssoUrl !== null, {
    message: 'A SAML upstream needs a single sign-on URL',
    path: ['ssoUrl'],
  })
  .refine((v) => v.protocol !== 'saml' || !v.wantAssertionsSigned || v.idpCertificates.length > 0, {
    message: 'Requiring signed assertions needs at least one certificate to check them against',
    path: ['idpCertificates'],
  });
export type UpstreamIdpRequest = z.input<typeof upstreamIdpRequest>;

/**
 * Every group mapping of one upstream identity provider, replaced as a set.
 *
 * `value` is the group name or id exactly as the provider asserts it. It is
 * compared whole and case-sensitively: a prefix or a pattern would let a
 * provider that can name its own groups choose which Syntra group it lands in.
 */
export const upstreamGroupMappingsRequest = z
  .object({
    mappings: z
      .array(
        z
          .object({
            value: z.string().trim().min(1).max(256),
            groupId: z.string().uuid(),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();
export type UpstreamGroupMappingsRequest = z.input<typeof upstreamGroupMappingsRequest>;

/**
 * What a test of a saved provider found. Codes, not sentences: the console
 * words each one in the reader's language. `message` is the cause as the
 * failing step reported it, where there was one.
 */
export const upstreamTestResponse = z.object({
  ok: z.boolean(),
  checks: z.array(
    z.object({
      check: z.enum([
        'discovery',
        'endpoints',
        'signing_keys',
        'signing_algorithm',
        'client_secret',
        'sso_url',
        'certificates',
      ]),
      status: z.enum(['ok', 'warning', 'failed']),
      message: z.string().nullable(),
    }),
  ),
  /** OIDC: what the provider's discovery document says. */
  discovered: z
    .object({
      issuer: z.string(),
      authorizationEndpoint: z.string().nullable(),
      tokenEndpoint: z.string().nullable(),
      userinfoEndpoint: z.string().nullable(),
      jwksUri: z.string().nullable(),
    })
    .nullable(),
  /** SAML: the signing certificates on file. */
  certificates: z.array(
    z.object({
      subject: z.string().nullable(),
      notAfter: z.string().nullable(),
      expired: z.boolean(),
    }),
  ),
});
export type UpstreamTestResponse = z.infer<typeof upstreamTestResponse>;

/** The members a delete was shown, so a count that moved since refuses it. */
export const upstreamDeleteQuery = z
  .object({
    ackLinks: z.coerce.number().int().min(0),
    ackMemberships: z.coerce.number().int().min(0),
  })
  .strict();

/**
 * A metadata import, by upload or by address.
 *
 * `wantAuthnRequestsSigned` rides along because metadata cannot decide it.
 * An SP's `EntityDescriptor` says what the SP *is*, not what this tenant
 * should demand of it, and the safe default (ruling A2-10) is unsatisfiable
 * for a service provider that publishes no signing certificate. Rather than
 * silently downgrading the tenant's posture from a document somebody was
 * talked into uploading, the import refuses that combination and this field is
 * how an administrator says "yes, I know, this one does not sign".
 */
const importOptions = {
  wantAuthnRequestsSigned: z.boolean().optional(),
};

export const spMetadataImportRequest = z.union([
  z.object({ xml: z.string().min(1).max(1_048_576), ...importOptions }),
  z.object({ url: endpoint, ...importOptions }),
]);
export type SpMetadataImportRequest = z.input<typeof spMetadataImportRequest>;

/**
 * A named set of claim mappings, stamped onto many applications.
 *
 * `mappings` reuses `claimMappingRequest` — the same validation a single
 * mapping gets, because a set is a list of exactly those. A second, looser
 * schema here would let a set hold a mapping the direct route refuses, and the
 * refusal would surface only when somebody applied it.
 */
export const claimMappingSetRequest = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).nullable().default(null),
    protocol: z.enum(['saml', 'oidc']),
    mappings: z.array(claimMappingRequest).min(1).max(64),
  })
  .refine((v) => v.mappings.every((m) => m.protocol === v.protocol), {
    message: 'Every mapping in a set must be for the set’s own protocol',
    path: ['mappings'],
  });
export type ClaimMappingSetRequest = z.input<typeof claimMappingSetRequest>;

/**
 * "New application" in one step: the tile, how people sign in, and which
 * claims it receives.
 *
 * SAML takes the service provider's metadata (pasted or by URL), or its
 * entity ID, ACS URL and Name ID format typed in. The same signing rule as
 * `samlConfigRequest` applies: requiring signed requests needs a certificate,
 * from the metadata or pasted here.
 */
export const setupApplicationRequest = z
  .object({
    name: z.string().trim().min(1).max(128),
    /** Absent derives a free one from the name. */
    slug: applicationSlug.optional(),
    description: z.string().max(1024).optional(),
    category: z.string().trim().max(64).optional(),
    launchUrl: z
      .string()
      .max(2048)
      .refine(isLaunchableUrl, { message: 'Must be an http or https URL' })
      .optional(),
    protocol: z.enum(['bookmark', 'saml', 'oidc']),
    saml: z
      .object({
        metadataXml: z.string().min(1).max(1_048_576).optional(),
        metadataUrl: endpoint.optional(),
        spEntityId: z.string().trim().min(1).max(1024).optional(),
        acsUrls: z.array(endpoint).max(16).default([]),
        nameIdFormat: z
          .string()
          .max(256)
          .default('urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'),
        spCertificates: z.array(pemCertificate).max(8).default([]),
        wantAuthnRequestsSigned: z.boolean().default(true),
      })
      .strict()
      .optional(),
    oidc: z
      .object({
        redirectUris: z.array(endpoint).min(1).max(16),
        scopes: z.array(z.string().max(64)).max(32).default(['openid', 'profile', 'email']),
      })
      .strict()
      .optional(),
    /**
     * `standard` is email, first name, last name, display name and groups.
     * `set` stamps a saved claim set of the same protocol.
     */
    claims: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('standard') }),
        z.object({ kind: z.literal('set'), setId: z.string().uuid() }),
        z.object({ kind: z.literal('none') }),
      ])
      .default({ kind: 'standard' }),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.protocol === 'bookmark' && v.launchUrl === undefined) {
      ctx.addIssue({ code: 'custom', path: ['launchUrl'], message: 'A link needs a launch URL' });
    }
    if (v.protocol === 'oidc') {
      if (v.oidc === undefined) {
        ctx.addIssue({ code: 'custom', path: ['oidc', 'redirectUris'], message: 'Add at least one redirect URI' });
      }
      if (v.launchUrl === undefined) {
        ctx.addIssue({ code: 'custom', path: ['launchUrl'], message: 'An OpenID Connect application needs a launch URL' });
      }
    }
    if (v.protocol === 'saml') {
      const saml = v.saml;
      const fromMetadata = saml?.metadataXml !== undefined || saml?.metadataUrl !== undefined;
      if (saml === undefined || (!fromMetadata && saml.spEntityId === undefined)) {
        ctx.addIssue({ code: 'custom', path: ['saml', 'spEntityId'], message: 'Add the entity ID, or the metadata' });
      }
      if (saml !== undefined && !fromMetadata && saml.acsUrls.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['saml', 'acsUrls'], message: 'Add at least one ACS URL' });
      }
      if (saml !== undefined && !fromMetadata && saml.wantAuthnRequestsSigned && saml.spCertificates.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['saml', 'spCertificates'],
          message: 'Requiring signed requests needs the service provider’s signing certificate.',
        });
      }
    }
  });
export type SetupApplicationRequest = z.input<typeof setupApplicationRequest>;

export const setupApplicationResponse = z.object({
  applicationId: z.string().uuid(),
  slug: z.string(),
  name: z.string(),
  protocol: z.enum(['saml', 'oidc', 'bookmark']),
  clientId: z.string().optional(),
  clientSecret: z.string().optional(),
});

/** Person fields an LDAP attribute can be filled from. Mirrors `LDAP_SOURCE_FIELDS` in core. */
export const ldapSourceField = z.enum(['login', 'email', 'displayName', 'givenName', 'familyName', 'externalId']);

/**
 * An LDAP application's settings. `baseDn` absent keeps the current one, or
 * on first save takes the default (`dc=<tenant-slug>,dc=syntra`).
 */
export const ldapConfigRequest = z
  .object({
    baseDn: z.string().trim().min(1).max(512).optional(),
    attributeMapping: z.record(z.string().max(64), ldapSourceField).optional(),
    primaryPasswordAllowed: z.boolean().optional(),
  })
  .strict();
export type LdapConfigRequest = z.input<typeof ldapConfigRequest>;

export const ldapConfigResponse = z.object({
  applicationId: z.string().uuid(),
  baseDn: z.string(),
  attributeMapping: z.record(z.string(), ldapSourceField),
  primaryPasswordAllowed: z.boolean(),
  /** The bind DN a person uses, with `{login}` where their login goes. */
  personBindDn: z.string(),
  /** The bind DN a service account uses, with `{login}` where its login goes. */
  serviceBindDn: z.string(),
});
export type LdapConfigResponse = z.infer<typeof ldapConfigResponse>;

/** A request header name. Core checks the characters and the reserved names. */
const proxyHeaderName = z.string().trim().min(1).max(64);

/**
 * A Proxy (forward-auth) application's settings. A header name left out keeps
 * its current value, or on the first save takes the default (`Remote-User`,
 * `Remote-Email`, `Remote-Name`, `Remote-Groups`).
 */
export const proxyConfigRequest = z
  .object({
    /** Scheme, host and port the reverse proxy serves the application at. No path. */
    externalUrl: z.string().trim().min(1).max(300),
    userHeader: proxyHeaderName.optional(),
    emailHeader: proxyHeaderName.optional(),
    nameHeader: proxyHeaderName.optional(),
    groupsHeader: proxyHeaderName.optional(),
    /** How long a sign-in to the application lasts before the browser returns to Syntra. */
    sessionMinutes: z.number().int().min(5).max(1440).optional(),
    /** Replace the proxy secret. The new one is in the response, once. */
    rotateSecret: z.boolean().optional(),
  })
  .strict();
export type ProxyConfigRequest = z.input<typeof proxyConfigRequest>;

export const proxyConfigResponse = z.object({
  applicationId: z.string().uuid(),
  externalUrl: z.string(),
  userHeader: z.string(),
  emailHeader: z.string(),
  nameHeader: z.string(),
  groupsHeader: z.string(),
  sessionMinutes: z.number().int(),
  /** Syntra's own address for this organization: where the proxy sends its checks. */
  syntraUrl: z.string(),
  /** The path of this application's forward-auth routes, on Syntra and on the application's host. */
  pathPrefix: z.string(),
  /** Answers 200, 401 or 403. For nginx `auth_request`. */
  verifyUrl: z.string(),
  /** Answers 200, 403, or a redirect to sign-in. For Traefik and Caddy. */
  verifyRedirectUrl: z.string(),
  /** Ends the session on the application's host. */
  signOutUrl: z.string(),
  /** The request header the proxy sends its secret in. */
  secretHeader: z.string(),
  /** The proxy secret. Present on the first save and after `rotateSecret`, never again. */
  secret: z.string().optional(),
});
export type ProxyConfigResponse = z.infer<typeof proxyConfigResponse>;

export const appPasswordCreateRequest = z
  .object({
    applicationId: z.string().uuid(),
    name: z.string().trim().min(1).max(100),
    /** ISO date-time, or null for none. */
    expiresAt: z.string().datetime({ offset: true }).nullable().default(null),
  })
  .strict();
export type AppPasswordCreateRequest = z.input<typeof appPasswordCreateRequest>;

export const appPasswordView = z.object({
  id: z.string().uuid(),
  name: z.string(),
  applicationId: z.string().uuid(),
  applicationName: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type AppPasswordView = z.infer<typeof appPasswordView>;

/**
 * Returned once, on creation. Nothing reads `password` back. `bindDn` is the
 * DN to bind with for an LDAP application, and null for a RADIUS application,
 * where `userName` (the login) is what the device asks for.
 */
export const appPasswordCreated = appPasswordView.extend({ password: z.string(), bindDn: z.string().nullable(), userName: z.string() });
export type AppPasswordCreated = z.infer<typeof appPasswordCreated>;

export const appPasswordListResponse = z.object({ appPasswords: z.array(appPasswordView) });
export type AppPasswordListResponse = z.infer<typeof appPasswordListResponse>;

/** One `ldap.bind` audit event of an LDAP application. */
export const ldapRecentBind = z.object({
  /** The audit event's id. */
  id: z.string().uuid(),
  occurredAt: z.string(),
  login: z.string().nullable(),
  accountKind: z.enum(['person', 'service']).nullable(),
  sourceIp: z.string().nullable(),
  outcome: z.enum(['success', 'failure']),
  /** Why the bind was refused, as the audit event records it; null for a success. */
  reason: z.string().nullable(),
  credential: z.enum(['app_password', 'primary_password']).nullable(),
});
export type LdapRecentBind = z.infer<typeof ldapRecentBind>;

/** A login or an address the bind throttle is refusing now. */
export const ldapBindBlock = z.object({
  scope: z.enum(['login', 'address']),
  login: z.string().nullable(),
  address: z.string().nullable(),
  blockedUntil: z.string(),
});
export type LdapBindBlock = z.infer<typeof ldapBindBlock>;

export const ldapBindActivityResponse = z.object({
  /** Newest first, at most 10. */
  recentBinds: z.array(ldapRecentBind),
  /** Blocks in force, the longest first. */
  blocked: z.array(ldapBindBlock),
});
export type LdapBindActivityResponse = z.infer<typeof ldapBindActivityResponse>;

/** An attribute an Access-Accept may carry. Mirrors `RADIUS_REPLY_ATTRIBUTES` in core. */
export const radiusReplyAttributeName = z.enum(['Class', 'Filter-Id', 'Session-Timeout', 'Idle-Timeout']);

export const radiusReplyAttribute = z
  .object({
    attribute: radiusReplyAttributeName,
    value: z.string().trim().min(1).max(253),
    /** Sent only to members of this group; null sends it to everyone. Class and Filter-Id only. */
    groupId: z.string().uuid().nullable().default(null),
  })
  .strict();

/** A RADIUS application's settings. A field left out keeps its current value. */
export const radiusConfigRequest = z
  .object({
    primaryPasswordAllowed: z.boolean().optional(),
    /** After a correct password, ask for an authenticator-app code (Access-Challenge). */
    totpRequired: z.boolean().optional(),
    replyAttributes: z.array(radiusReplyAttribute).max(32).optional(),
  })
  .strict();
export type RadiusConfigRequest = z.input<typeof radiusConfigRequest>;

export const radiusClientView = z.object({
  id: z.string().uuid(),
  name: z.string(),
  /** CIDR, e.g. `192.0.2.10/32`. */
  address: z.string(),
  createdAt: z.string(),
  /** When the shared secret was last set. */
  secretSetAt: z.string(),
});
export type RadiusClientView = z.infer<typeof radiusClientView>;

export const radiusConfigResponse = z.object({
  applicationId: z.string().uuid(),
  primaryPasswordAllowed: z.boolean(),
  totpRequired: z.boolean(),
  replyAttributes: z.array(
    z.object({ attribute: radiusReplyAttributeName, value: z.string(), groupId: z.string().uuid().nullable() }),
  ),
  clients: z.array(radiusClientView),
});
export type RadiusConfigResponse = z.infer<typeof radiusConfigResponse>;

export const radiusClientCreateRequest = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** An address (`192.0.2.10`) or a CIDR range (`192.0.2.0/24`), IPv4 or IPv6. */
    address: z.string().trim().min(1).max(64),
  })
  .strict();
export type RadiusClientCreateRequest = z.input<typeof radiusClientCreateRequest>;

/** Returned once, when a client is added or its secret replaced. Nothing reads `secret` back. */
export const radiusClientSecretResponse = z.object({ client: radiusClientView, secret: z.string() });
export type RadiusClientSecretResponse = z.infer<typeof radiusClientSecretResponse>;
