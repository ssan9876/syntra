import type { z } from 'zod';
import type { TargetConnector, TargetPasswordReset } from './types.js';
import { traceConnector } from './observability/tracing.js';
import { safeWrite } from './safe-write.js';
import { adPasswordReset, adTargetConnector } from './ad/connector.js';
import { adTargetConfigSchema } from './ad/config.js';
import { scimTargetConnector } from './scim/connector.js';
import { scim2TargetConfigSchema } from './scim/config.js';
import { httpTargetConnector } from './http/connector.js';
import { httpTargetConfigSchema } from './http/document.js';
import { entraPasswordReset, entraTargetConnector } from './entra/connector.js';
import { entraTargetConfigSchema } from './entra/config.js';
import { remoteTargetConnector } from './remote/connector.js';
import { remoteTargetConfigSchema } from './remote/config.js';

/**
 * Every `TargetSystem.type` this package can read. A plain lookup, not
 * reflection or a plugin loader — `target-service.ts`'s own comment on
 * `TARGET_TYPES` says why: "a second connector family needs no migration"
 * refers to the database column, not to this list, which is exactly as
 * closed as `adTargetConnector` being the only thing `target-service.ts`
 * imported before this file existed. Adding a third connector is one more
 * entry in each of the two records below, not a new mechanism.
 */
export const TARGET_CONNECTOR_TYPES = ['activeDirectory', 'scim2', 'httpJson', 'entraId', 'remote'] as const;
export type TargetConnectorType = (typeof TARGET_CONNECTOR_TYPES)[number];

export class UnknownTargetConnectorTypeError extends Error {
  constructor(readonly type: string) {
    super(
      `Unknown target type "${type}". Known types: ${TARGET_CONNECTOR_TYPES.join(', ')}`,
    );
    this.name = 'UnknownTargetConnectorTypeError';
  }
}

/**
 * Type-erased to `never` deliberately: each connector's real `Config` differs
 * (`AdTargetConfig & { bindPassword }` vs `Scim2TargetConfig & { bearerToken
 * }`), and this map exists precisely so a caller can select one *by
 * `TargetSystem.type` at runtime*, when no static type can name which one it
 * will get. The caller supplies the merged config object (the stored `config`
 * JSON plus the vault-read credential) and is responsible for having built it
 * to match whichever type it read `TargetSystem.type` as — the same
 * responsibility `targetWithCredential` already carries for the single-
 * connector case this replaces.
 *
 * Each is wrapped in `safeWrite`, so a write that throws comes back as a
 * `transient` failure the run retries rather than a `failed` action it does not.
 */
const CONNECTORS: Record<TargetConnectorType, TargetConnector<never>> = {
  activeDirectory: safeWrite(adTargetConnector) as unknown as TargetConnector<never>,
  scim2: safeWrite(scimTargetConnector) as unknown as TargetConnector<never>,
  // One entry, like the others -- but this one covers many targets rather
  // than one. Its config carries the document that describes which.
  httpJson: safeWrite(httpTargetConnector) as unknown as TargetConnector<never>,
  // The native Microsoft Graph connector. The shipped `entra-id` document
  // above still works; this one is what the document could not express.
  entraId: safeWrite(entraTargetConnector) as unknown as TargetConnector<never>,
  // A connector service the operator runs (`@syntra/connector-sdk`). Still
  // one entry: the service's code runs in its own process, never in this one,
  // so this list stays exactly as closed as it was.
  remote: safeWrite(remoteTargetConnector) as unknown as TargetConnector<never>,
};

const CONFIG_SCHEMAS: Record<TargetConnectorType, z.ZodTypeAny> = {
  activeDirectory: adTargetConfigSchema,
  scim2: scim2TargetConfigSchema,
  httpJson: httpTargetConfigSchema,
  entraId: entraTargetConfigSchema,
  remote: remoteTargetConfigSchema,
};

/** The target types that can take a password set by Syntra (`syncPassword`). */
export const PASSWORD_SYNC_TARGET_TYPES = ['activeDirectory', 'entraId'] as const;

const PASSWORD_RESETS: Record<
  (typeof PASSWORD_SYNC_TARGET_TYPES)[number],
  TargetPasswordReset<never>
> = {
  activeDirectory: adPasswordReset as unknown as TargetPasswordReset<never>,
  entraId: entraPasswordReset as unknown as TargetPasswordReset<never>,
};

/** Null for a type that cannot take a password. */
export function targetPasswordResetFor(type: string): TargetPasswordReset<never> | null {
  return (PASSWORD_SYNC_TARGET_TYPES as readonly string[]).includes(type)
    ? PASSWORD_RESETS[type as (typeof PASSWORD_SYNC_TARGET_TYPES)[number]]
    : null;
}

function isKnownType(type: string): type is TargetConnectorType {
  return (TARGET_CONNECTOR_TYPES as readonly string[]).includes(type);
}

export function targetConnectorFor(type: string): TargetConnector<never> {
  if (!isKnownType(type)) throw new UnknownTargetConnectorTypeError(type);
  // Spanned per operation when tracing is on (family and method only, never
  // the arguments); the connector itself when off.
  return traceConnector(type, CONNECTORS[type]);
}

/**
 * The adapter versions this BUILD implements, per type.
 *
 * The lifecycle catalog (`metadata.ts`) says which releases exist and what
 * each is certified for; this says which of them the running code can
 * actually execute. Today each type has one implementation. When a new
 * adapter version ships beside the old one -- so it can be canaried on
 * selected targets while the rest stay on the certified release -- it is one
 * more entry here, and rolling a target back selects the old entry again.
 */
const IMPLEMENTATIONS: Record<TargetConnectorType, Record<string, TargetConnector<never>>> = {
  activeDirectory: { '1.0.0': CONNECTORS.activeDirectory },
  scim2: { '1.0.0': CONNECTORS.scim2 },
  httpJson: { '1.0.0': CONNECTORS.httpJson },
  entraId: { '1.0.0': CONNECTORS.entraId },
  remote: { '1.0.0': CONNECTORS.remote },
};

export class AdapterVersionNotImplementedError extends Error {
  constructor(
    readonly type: string,
    readonly adapterVersion: string,
  ) {
    super(`${type} adapter ${adapterVersion} is not in this build.`);
    this.name = 'AdapterVersionNotImplementedError';
  }
}

export function implementedAdapterVersions(type: string): string[] {
  if (!isKnownType(type)) return [];
  return Object.keys(IMPLEMENTATIONS[type]);
}

/** The implementation of one exact adapter release. */
export function targetConnectorForRelease(type: string, adapterVersion: string): TargetConnector<never> {
  if (!isKnownType(type)) throw new UnknownTargetConnectorTypeError(type);
  const implementation = IMPLEMENTATIONS[type][adapterVersion];
  if (!implementation) throw new AdapterVersionNotImplementedError(type, adapterVersion);
  return implementation;
}

export function targetConfigSchemaFor(type: string): z.ZodTypeAny {
  if (!isKnownType(type)) throw new UnknownTargetConnectorTypeError(type);
  return CONFIG_SCHEMAS[type];
}
