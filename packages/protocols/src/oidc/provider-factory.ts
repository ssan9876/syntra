import Provider, { type Configuration } from 'oidc-provider';
import { AUTHORIZATION_CODE_TTL_SECONDS } from '@syntra/core';
import { makeAdapterFactory } from './adapter.js';
import { syntraInteractionPolicy } from './interaction-prompt.js';

export interface AccountClaims {
  accountId: string;
  claims: Record<string, unknown>;
}

/**
 * A client's own token lifetimes, carried alongside its metadata.
 *
 * Not `extraClientMetadata`: oidc-provider would then validate and republish
 * these as client metadata, and they are Syntra's settings about a client
 * rather than the client's own. `providerFor` lifts the key off before the
 * metadata reaches the library, and keeps the map for the `ttl` functions
 * below to read by client id. The provider is rebuilt whenever a tenant's
 * clients change (`oidcConfigGeneration`), so the map cannot drift from the
 * `clients` array it was built beside.
 */
export interface ClientTtl {
  /** Seconds. Also the lifetime of a client-credentials token. */
  accessToken: number;
  /** Seconds. `0` means this client is issued no refresh tokens at all. */
  refreshToken: number;
}

/** One client's metadata, plus the lifetimes oidc-provider must not see. */
export type SyntraClientMetadata = Record<string, unknown> & {
  client_id: string;
  syntraTtl?: ClientTtl;
};

/** The device authorization grant's name at the token endpoint (RFC 8628). */
export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/**
 * How long a device code and its user code live, in seconds.
 *
 * Ten minutes: long enough to find a phone, sign in and pass a second factor,
 * short enough that a code read off somebody's screen is soon worth nothing.
 */
export const DEVICE_CODE_TTL_SECONDS = 600;

/**
 * The polling interval a device is told, in seconds. RFC 8628's own default,
 * sent explicitly because oidc-provider leaves the member out and the token
 * endpoint answers `slow_down` to a device that polls faster.
 */
export const DEVICE_POLL_INTERVAL_SECONDS = 5;

export interface ProviderDeps {
  /** Reads the user and their mapped claims. Returns null if unknown. */
  findAccount(accountId: string, clientId: string | null): Promise<AccountClaims | null>;
  /** Every OIDC client this tenant has, in oidc-provider's metadata shape. */
  loadClients(): Promise<SyntraClientMetadata[]>;
  /** The tenant's published JWKS: active key first, outgoing beside it. */
  jwks(): Promise<{ keys: Record<string, unknown>[] }>;
  /** Where an unresolved interaction sends the browser. */
  interactionUrl(uid: string): string;
  cookieKeys: string[];
}

/**
 * What a client with no lifetimes of its own gets. Both were the tenant-wide
 * constants in the `ttl` block before per-client lifetimes were honoured, so
 * an existing deployment's behaviour is unchanged for any client that never
 * had one set.
 */
const DEFAULT_TTL: ClientTtl = { accessToken: 3600, refreshToken: 1_209_600 };

/**
 * One cached Provider, with what it was built against.
 *
 * `generation` is the tenant's `oidcConfigGeneration` as read BEFORE the
 * clients and keys were loaded, so the Provider reflects at least that
 * generation (a change that lands mid-build bumps the counter past it, and the
 * next request rebuilds). Null for an entry built without one — a caller that
 * does not know the generation, such as a test reaching into the cache.
 */
interface CacheEntry {
  issuer: string;
  generation: number | null;
  provider: Promise<Provider>;
}

/**
 * A per-process Provider cache.
 *
 * THE CACHE IS PER PROCESS AND THAT IS FINE, because it is validated rather
 * than trusted. Each entry remembers the tenant's `oidcConfigGeneration` it
 * was built at; the caller passes the current value on every lookup, read
 * from the tenant row it loads per request anyway, and an entry older than
 * that is rebuilt. The counter is bumped by database triggers in the same
 * transaction as every change a Provider is built from — a client, an OIDC
 * signing key, a hostname — so a change committed through ANY replica, or by
 * the key-rotation job in the worker, is seen by every other replica on its
 * next request. There is no staleness window and no broadcast to miss.
 *
 * LISTEN/NOTIFY was the other candidate and is deliberately not used: it
 * needs a session-pinned connection, which PgBouncer in transaction pooling
 * mode does not provide, and a missed notification would be a silent stale
 * signer. The generation check is correct on its own, and costs nothing — the
 * value arrives in a query the request already makes.
 *
 * A factory rather than only module state so a test can hold two caches in
 * one process — two "replicas" — and prove a change through one is observed
 * by the other.
 */
export interface ProviderCache {
  providerFor(
    tenantId: string,
    issuer: string,
    deps: ProviderDeps,
    generation?: number,
  ): Promise<Provider>;
  /** A local fast path only. Other replicas learn from the generation. */
  invalidate(tenantId: string): void;
  clear(): void;
}

export function createProviderCache(): ProviderCache {
  const providers = new Map<string, CacheEntry>();

  const fresh = (entry: CacheEntry, issuer: string, generation: number | undefined) =>
    // The issuer too, not only the generation: a hostname change bumps the
    // generation as well, but the issuer is what oidc-provider stamps into
    // every token, and a cached Provider answering for a different one is
    // never right whatever the counter says.
    entry.issuer === issuer &&
    (generation === undefined ||
      // `>=`, not `===`: a request that read the tenant row just before a
      // concurrent change may arrive after the rebuild, and must not throw
      // away a NEWER Provider for its older number.
      (entry.generation !== null && entry.generation >= generation));

  return {
    async providerFor(tenantId, issuer, deps, generation) {
      const cached = providers.get(tenantId);
      if (cached && fresh(cached, issuer, generation)) return cached.provider;

      const entry: CacheEntry = {
        issuer,
        generation: generation ?? null,
        provider: buildProvider(tenantId, issuer, deps),
      };
      providers.set(tenantId, entry);
      try {
        return await entry.provider;
      } catch (error) {
        // A failed build must not be cached, or one bad client configuration
        // takes the tenant's OIDC offline until a restart. Only this entry:
        // a concurrent, newer build may already have replaced it.
        if (providers.get(tenantId) === entry) providers.delete(tenantId);
        throw error;
      }
    },
    invalidate(tenantId) {
      providers.delete(tenantId);
    },
    clear() {
      providers.clear();
    },
  };
}

/** The process's own cache, which the API serves from. */
const processCache = createProviderCache();

/**
 * Drop this process's cached Provider for a tenant.
 *
 * Not what keeps other replicas correct — `oidcConfigGeneration` is — but it
 * lets the replica that made a change skip even the comparison.
 */
export function invalidateProvider(tenantId: string): void {
  processCache.invalidate(tenantId);
}

export function invalidateAllProviders(): void {
  processCache.clear();
}

/**
 * One `Provider` per tenant, built lazily and cached, and rebuilt whenever
 * `generation` (the tenant's `oidcConfigGeneration`) has moved past the one
 * it was built at. See `createProviderCache`.
 *
 * `new Provider(issuer, setup)` fixes the issuer at construction and asserts
 * it is a single web URI (`lib/provider.js:70-82`). Syntra serves many tenants
 * with their own hostnames, so a single shared Provider would have to publish
 * one issuer for all of them — and a relying party validates the `iss` claim
 * against the issuer it discovered, so that is not a cosmetic problem. One
 * instance per tenant is the adaptation, and the issuer handed in comes from
 * `tenantProtocolIdentity`, never from a request header.
 *
 * `clients` is loaded at construction because oidc-provider validates client
 * metadata once. Any change to a tenant's clients bumps the tenant's
 * `oidcConfigGeneration`, so the next request — on any replica — rebuilds.
 * That is why client administration is a write that has a cache to invalidate
 * rather than a read the provider does per request.
 */
export function providerFor(
  tenantId: string,
  issuer: string,
  deps: ProviderDeps,
  generation?: number,
): Promise<Provider> {
  return processCache.providerFor(tenantId, issuer, deps, generation);
}

async function buildProvider(
  tenantId: string,
  issuer: string,
  deps: ProviderDeps,
): Promise<Provider> {
  const [loaded, jwks] = await Promise.all([deps.loadClients(), deps.jwks()]);

  // Split before oidc-provider sees anything. `syntraTtl` is Syntra's, and
  // the library rejects metadata it does not recognise.
  const ttls = new Map<string, ClientTtl>();
  const clients = loaded.map(({ syntraTtl, ...metadata }) => {
    if (syntraTtl) ttls.set(metadata.client_id, syntraTtl);
    return metadata;
  });

  /**
   * A client's lifetimes, falling back to the tenant-wide defaults.
   *
   * `client` can be undefined in oidc-provider's own type for some token
   * kinds, and a missing entry means a client registered before this existed
   * or one oidc-provider synthesised, so the fallback is not decorative.
   */
  const clientTtl = (client: { clientId?: string } | undefined): ClientTtl =>
    (client?.clientId !== undefined ? ttls.get(client.clientId) : undefined) ??
    DEFAULT_TTL;

  // oidc-provider only recognises a scope a client requests if it appears
  // in `configuration.scopes` — `openid`, `email` and `profile` arrive there
  // for free because `collectScopes` derives them from the `claims` object
  // below, but a scope with no matching claims block (an application
  // resource scope like `reports.read`, the shape a client-credentials
  // client uses) never would be, and every client that registered one would
  // fail client-metadata validation with "scope must only contain
  // Authorization Server supported scope values" — not at startup, but the
  // first time that client authenticates, which is a confusing place to
  // discover a registration mistake. Syntra's own `OidcClient.scopes` has no
  // fixed vocabulary (see `oidc-client-service.ts`), so every scope any
  // client in this tenant is actually registered for is unioned in here,
  // alongside the standard baseline oidc-provider ships as its default.
  const scopes = new Set(['openid', 'offline_access']);
  for (const client of clients as { scope?: string }[]) {
    for (const scope of (client.scope ?? '').split(' ').filter((s) => s !== '')) {
      scopes.add(scope);
    }
  }

  const deviceFlowEnabled = (clients as { grant_types?: string[] }[]).some((client) =>
    client.grant_types?.includes(DEVICE_CODE_GRANT),
  );

  const configuration: Configuration = {
    adapter: makeAdapterFactory(tenantId) as never,
    clients: clients as never,
    jwks: jwks as never,
    cookies: { keys: deps.cookieKeys },
    scopes: [...scopes],

    // The user store stays Syntra's. This callback is the only way
    // oidc-provider learns anything about a person.
    findAccount: async (ctx, sub) => {
      const account = await deps.findAccount(sub, ctx.oidc?.client?.clientId ?? null);
      if (!account) return undefined;
      return {
        accountId: account.accountId,
        async claims() {
          return { sub: account.accountId, ...account.claims };
        },
      };
    },

    interactions: {
      url: async (_ctx, interaction) => deps.interactionUrl(interaction.uid),
      policy: syntraInteractionPolicy(),
    },

    // PKCE for every client, not only public ones. oidc-provider's default
    // requires it when the client authenticates with 'none'
    // (lib/helpers/defaults.js:319); spec section 7 asks for the
    // authorization code flow with PKCE without qualification, and a
    // confidential client that omits it is still vulnerable to code
    // interception on a shared device.
    pkce: { required: () => true },

    features: {
      devInteractions: { enabled: false },
      revocation: { enabled: true },
      introspection: { enabled: true },
      userinfo: { enabled: true },
      rpInitiatedLogout: {
        enabled: true,
        // Syntra's own session is ended by the logout route before
        // oidc-provider is handed control, so there is nothing to confirm.
        logoutSource: async (ctx, form) => {
          ctx.body = `<!doctype html><html><head><meta charset="utf-8"><title>Signing out</title></head><body onload="document.forms[0].submit()">${form}<noscript><button type="submit" form="op.logoutForm" name="logout" value="yes">Continue</button></noscript></body></html>`;
        },
      },
      clientCredentials: { enabled: true },
      /**
       * The device authorization grant, RFC 8628, as the library ships it:
       * the device authorization endpoint, the user code, the `DeviceCode`
       * artifact and the `device_code` grant at the token endpoint.
       *
       * On only while some client of this tenant has it turned on, so a
       * tenant that never uses it advertises no `device_authorization_endpoint`
       * and registers no routes for it. A client change rebuilds the provider.
       *
       * The library's own verification pages are NOT used and are not
       * reachable: `isProviderRoute` hands the catch-all none of them. The
       * person types the code into Syntra's web application, and
       * `routes/oidc-device.ts` records the approval after `authorize()`
       * allowed it. The three sources below answer 404 so that a route added
       * to the allow-list by mistake serves nothing, and never the library's
       * stock page.
       *
       * `base-20` and eight characters are the library's defaults and RFC
       * 8628 section 6.1's own example: 20^8 codes, about 34 bits, with no
       * vowels to spell anything and no digits to mistake for letters.
       */
      deviceFlow: {
        enabled: deviceFlowEnabled,
        charset: 'base-20',
        mask: '****-****',
        userCodeInputSource: async (ctx) => {
          ctx.status = 404;
        },
        userCodeConfirmSource: async (ctx) => {
          ctx.status = 404;
        },
        successSource: async (ctx) => {
          ctx.status = 404;
        },
      },
      resourceIndicators: { enabled: false },
      /**
       * Back-channel logout, so a relying party is TOLD when a session ends
       * rather than holding its own until it expires.
       *
       * `ack` is oidc-provider's acknowledgement that this draft's shape may
       * change between its releases; the version is pinned in package.json,
       * so the acknowledgement is a statement about upgrades rather than
       * about this deployment.
       *
       * Enabling it here is what puts `backchannel_logout_supported` in
       * discovery and lets a client register a `backchannel_logout_uri`.
       * DELIVERY is Syntra's own, in `access/logout-delivery.ts`: the
       * library sends on its own session lifecycle, and Syntra's revocations
       * -- an administrator ending a session, a password reset, a
       * deactivation -- are not its session lifecycle.
       */
      backchannelLogout: { enabled: true },
    },

    // Consent is administrative here: an application a user is assigned is
    // one the organization has already decided they may use, and a consent
    // screen per launch is friction with no decision behind it. The grant
    // is created for whatever the client is registered for.
    loadExistingGrant: async (ctx) => {
      const grantId =
        (ctx.oidc.result?.consent as { grantId?: string } | undefined)?.grantId ??
        ctx.oidc.session?.grantIdFor(ctx.oidc.client!.clientId);
      if (grantId) return ctx.oidc.provider.Grant.find(grantId);

      const grant = new ctx.oidc.provider.Grant({
        clientId: ctx.oidc.client!.clientId,
        accountId: ctx.oidc.session!.accountId,
      });
      grant.addOIDCScope(ctx.oidc.params!.scope as string);
      await grant.save();
      return grant;
    },

    // The claims a tenant mapped for an application belong in the id_token,
    // not only at /userinfo. oidc-provider's default (`conformIdTokenClaims:
    // true`) strips the id_token to `sub` alone whenever an access token is
    // issued alongside it — OIDC Core section 5.4 permits that, and it is the
    // right default for an OP whose relying parties all call /userinfo. It is
    // the wrong one here: Syntra's whole claim-mapping feature is per
    // application, and the common relying party for an internal application
    // reads the id_token and never calls /userinfo, which would leave every
    // mapping silently unreleased. `/userinfo` stays enabled, so the claims
    // are available both ways.
    conformIdTokenClaims: false,

    claims: {
      openid: ['sub'],
      email: ['email', 'email_verified'],
      profile: ['name', 'preferred_username', 'given_name', 'family_name', 'updated_at'],
    },

    // A refresh token is issued when the client asked for offline_access and
    // is registered for the grant — the standard's rule, stated explicitly
    // rather than left to a default that has changed between versions.
    issueRefreshToken: async (_ctx, client, code) =>
      client.grantTypeAllowed('refresh_token') && code.scopes.has('offline_access'),

    // Syntra's own paths. `end_session` is answered by
    // `registerOidcLogoutRoutes` first — it ends the Syntra session — and
    // then handed on to oidc-provider.
    routes: { end_session: '/session/end', userinfo: '/me' },

    // RS256 only. `none` is not an algorithm and HS256 with a client secret
    // invites the alg-confusion class of bug outright.
    enabledJWA: {
      idTokenSigningAlgValues: ['RS256'],
      userinfoSigningAlgValues: ['RS256'],
      requestObjectSigningAlgValues: ['RS256'],
    },

    // Per client where the administrator set one, per tenant otherwise.
    //
    // These were columns on `OidcClient`, validated by the contract, stored,
    // and returned by `GET` -- and read by nothing. An administrator setting
    // `accessTokenTtlSeconds: 3600` was answered 200, saw it echoed back,
    // and got tokens on the library's default. That is the shape ruling
    // A2-10 was made about: a setting made inert by a later layer.
    //
    // `ClientCredentials` had no entry at all, so machine tokens ran on
    // oidc-provider's default and the library said so at every boot:
    // "default ttl.ClientCredentials function called, you SHOULD change it".
    // A machine token's lifetime is the client's access-token lifetime;
    // there is no second setting for it and inventing one would be a third
    // number an administrator has to keep in step.
    ttl: {
      AccessToken: (_ctx, _token, client) => clientTtl(client).accessToken,
      ClientCredentials: (_ctx, _token, client) => clientTtl(client).accessToken,
      // The same constant `AuthorizationDecision` uses for its own lifetime.
      AuthorizationCode: AUTHORIZATION_CODE_TTL_SECONDS,
      DeviceCode: DEVICE_CODE_TTL_SECONDS,
      IdToken: 3600,
      // Never zero: a client whose refresh lifetime is 0 is not registered
      // for the grant at all (see `loadClients`), so nothing reaches here
      // asking for a token that expires the instant it is minted.
      RefreshToken: (_ctx, _token, client) =>
        clientTtl(client).refreshToken || DEFAULT_TTL.refreshToken,
      Interaction: 900,
      Session: 43200,
      Grant: 1209600,
    },

    // Rotate on every use, not on oidc-provider's default 70%-of-lifetime
    // heuristic. Rotation is what makes a leaked refresh token detectable:
    // the legitimate client and the attacker both present the same token,
    // the second presentation is a replay, and oidc-provider revokes the
    // whole grant. A token that is not rotated is a bearer credential valid
    // for two weeks with no way to notice it was copied.
    rotateRefreshToken: true,
  };

  const provider = new Provider(issuer, configuration);
  // Behind a TLS-terminating proxy the raw request looks like HTTP. Fastify
  // is already told what to trust via TRUST_PROXY; this tells Koa the same
  // thing, or every cookie oidc-provider sets is dropped as insecure.
  provider.proxy = true;

  // `interval` on the device authorization response. oidc-provider builds
  // that body and leaves the member out; a device then assumes RFC 8628's
  // default, which is the same number, but a client told nothing has no
  // reason to expect `slow_down`. Added after the library has answered, on
  // its success body only.
  provider.use(async (ctx, next) => {
    await next();
    const body = ctx.body as Record<string, unknown> | null | undefined;
    if (
      ctx.oidc?.route === 'device_authorization' &&
      ctx.status === 200 &&
      body !== null &&
      typeof body === 'object' &&
      typeof body.device_code === 'string'
    ) {
      body.interval = DEVICE_POLL_INTERVAL_SECONDS;
    }
  });
  return provider;
}
