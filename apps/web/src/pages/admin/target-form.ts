import { formatNow } from '../../i18n/format-now.js';
/**
 * The target editor's form shape and the pure functions that move data
 * between it and the API.
 *
 * Split out of `TargetDetailPage.tsx` so the page component holds only what
 * actually needs React: these are plain data transforms, easiest to read (and
 * to test) with no hooks or JSX in the way.
 */

/**
 * The anchor of the Org units section on the target's edit form. An org
 * unit's Containers panel links to it when it recommends turning mirroring on
 * -- a link rather than a button there, because the switch is per TARGET and
 * places every unit, and this section is where its preview is.
 */
export const ORG_UNITS_ANCHOR = 'org-units';

export type TlsMode = 'ldaps' | 'starttls';
export type EnforcementMode = 'additive' | 'authoritative';
export type TargetType = 'activeDirectory' | 'scim2' | 'httpJson' | 'entraId' | 'remote';

export interface Target {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  enabled: boolean;
  autoApply: boolean;
  /** Absent from an older API, which is read as off. */
  autoConfirmRenames?: boolean;
  /** Mirror the org-unit tree as OUs. Absent from an older API: off. */
  mirrorOrgUnits?: boolean;
  /** Push new Syntra passwords to this target. Absent from an older API: off. */
  syncPassword?: boolean;
  /** Where the mirrored tree hangs; null means the base DN. */
  orgUnitRootDn?: string | null;
  /**
   * What the connector declares. Absent from an older API, which is read as
   * "unknown" and offers the setting -- the server refuses it where it cannot
   * work, with a message that says why.
   */
  placesAccountsInContainers?: boolean;
  schedule: string | null;
  enforcementMode: EnforcementMode;
  preHireDays: number;
  entitlementRevocationDelayDays: number;
  disableGraceDays: number;
  archiveAfterDays: number | null;
  /** Null means never. Absent from an older API: never. */
  deleteAfterDays?: number | null;
  reenableWithoutConfirmationDays: number;
  renameEnabled: boolean;
  createAccountThresholdPercent: number;
  disableAccountThresholdPercent: number;
  archiveAccountThresholdPercent: number;
  /** Absent from an older API: the default, 2. */
  deleteAccountThresholdPercent?: number;
  revokeEntitlementThresholdPercent: number;
  deactivateSyntraUserThresholdPercent: number;
  perEntitlementThresholdPercent: number;
  personPopulationDropPercent: number;
  maxAttempts: number;
  consecutiveSkippedRuns: number;
  lastSkipReason: string | null;
  externalWritesPausedAt: string | null;
  externalWritesPausedByUserId: string | null;
  externalWritesPauseReason: string | null;
  externalWritesPauseExpiresAt: string | null;
  externalWritesResumedAt: string | null;
  externalWritesResumedByUserId: string | null;
  maintenanceWindowEnabled: boolean;
  maintenanceWindowDays: number[];
  maintenanceWindowStartMinute: number | null;
  maintenanceWindowDurationMinutes: number | null;
}

export interface Form {
  name: string;
  type: TargetType;
  url: string;
  tlsMode: TlsMode;
  rejectUnauthorized: boolean;
  bindDn: string;
  // Shared by both connector types: the Active Directory bind password and
  // the SCIM bearer token are both, structurally, "the one credential this
  // target holds" -- `CreateTargetInput.bindPassword` names it that
  // generically for exactly this reason, so the form does too rather than
  // inventing a second field that means the same thing.
  bindPassword: string;
  baseDn: string;
  entitlementSearchBase: string;
  archiveContainer: string;
  // SCIM 2.0 only.
  baseUrl: string;
  userResourcePath: string;
  groupResourcePath: string;
  // Declarative HTTP only. `documentKey` is which shipped document was
  // started from -- kept so the picker can show it, never sent: the document
  // itself is what is stored, so editing a shipped one later cannot change a
  // target that was built from it.
  documentKey: string;
  documentJson: string;
  // Connector service only: whether runs may send it `delete_account`.
  deleteAccounts: boolean;
  // Microsoft Graph's OAuth values. These remain ordinary target configuration
  // (identifiers, not credentials); the client secret stays in the vault.
  entraTenantId: string;
  entraClientId: string;
  // Native Entra ID only: where the ProvisionAction id is recorded on a
  // created user. `employeeId` or one of the fifteen extension attributes.
  entraCorrelationField: string;
  // Native Entra ID only: the domain a new user's userPrincipalName is
  // completed with. Blank sends nothing, which is right only when the tenant
  // id is itself a domain. Not a transport setting: changing it never asks
  // for the client secret again.
  entraUserPrincipalDomain: string;
  // Native Entra ID only: grant a group directly even when the person holds
  // it through a nested group.
  entraRequireDirectMembership: boolean;
  schedule: string;
  enabled: boolean;
  autoApply: boolean;
  autoConfirmRenames: boolean;
  syncPassword: boolean;
  mirrorOrgUnits: boolean;
  orgUnitRootDn: string;
  enforcementMode: EnforcementMode;
  preHireDays: string;
  entitlementRevocationDelayDays: string;
  disableGraceDays: string;
  archiveAfterDays: string;
  deleteAfterDays: string;
  reenableWithoutConfirmationDays: string;
  renameEnabled: boolean;
  createAccountThresholdPercent: string;
  disableAccountThresholdPercent: string;
  archiveAccountThresholdPercent: string;
  deleteAccountThresholdPercent: string;
  revokeEntitlementThresholdPercent: string;
  deactivateSyntraUserThresholdPercent: string;
  perEntitlementThresholdPercent: string;
  personPopulationDropPercent: string;
  maxAttempts: string;
}

export const BLANK: Form = {
  name: '',
  type: 'activeDirectory',
  url: 'ldaps://',
  // No `plain`. `targetConfigSchema` does not offer it, and a target that
  // could be configured to write in the clear is a target that eventually
  // does.
  tlsMode: 'ldaps',
  rejectUnauthorized: true,
  bindDn: '',
  bindPassword: '',
  baseDn: '',
  entitlementSearchBase: '',
  archiveContainer: '',
  baseUrl: 'https://',
  userResourcePath: '/Users',
  groupResourcePath: '/Groups',
  documentKey: '',
  documentJson: '',
  deleteAccounts: false,
  entraTenantId: '',
  entraClientId: '',
  entraCorrelationField: 'employeeId',
  entraUserPrincipalDomain: '',
  entraRequireDirectMembership: false,
  schedule: '',
  enabled: true,
  autoApply: false,
  autoConfirmRenames: false,
  syncPassword: false,
  mirrorOrgUnits: false,
  orgUnitRootDn: '',
  enforcementMode: 'additive',
  preHireDays: '0',
  entitlementRevocationDelayDays: '0',
  disableGraceDays: '0',
  archiveAfterDays: '',
  // What the server gives a new Active Directory or Entra ID target. A REST
  // API or connector service target starts at never: see `initialDeleteAfterDays`.
  deleteAfterDays: '30',
  reenableWithoutConfirmationDays: '7',
  renameEnabled: false,
  createAccountThresholdPercent: '20',
  disableAccountThresholdPercent: '10',
  archiveAccountThresholdPercent: '2',
  deleteAccountThresholdPercent: '2',
  revokeEntitlementThresholdPercent: '10',
  deactivateSyntraUserThresholdPercent: '10',
  perEntitlementThresholdPercent: '50',
  personPopulationDropPercent: '20',
  maxAttempts: '3',
};

/** Config keys this form owns. Anything else on a saved target is carried through. */
export const OWNED_CONFIG_KEYS = [
  'url',
  'tlsMode',
  'rejectUnauthorized',
  'bindDn',
  'baseDn',
  'entitlementSearchBase',
  'archiveContainer',
  'baseUrl',
  'userResourcePath',
  'groupResourcePath',
  // Native Entra ID. `managedAttributes`, `groupScope` and the rest are
  // carried through untouched.
  'tenantId',
  'clientId',
  'correlationField',
  'userPrincipalDomain',
  'requireDirectMembership',
  // Connector service.
  'deleteAccounts',
];

export const ENTRA_CORRELATION_FIELDS = [
  'employeeId',
  ...Array.from({ length: 15 }, (_, i) => `extensionAttribute${i + 1}`),
];

/** Target types whose connector always deletes accounts (`delete_account`). */
export const DELETE_CAPABLE_TYPES: ReadonlySet<string> = new Set(['activeDirectory', 'entraId']);

/**
 * Target types whose delete is declared per target: a connector document's
 * `account.delete`, a connector service target's `deleteAccounts`.
 */
export const DELETE_DECLARED_TYPES: ReadonlySet<string> = new Set(['httpJson', 'remote']);

/** The field spellings the server reads an account's enabled state from. */
const ENABLED_SPELLINGS = new Set(['active', 'enabled', 'accountenabled']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Whether a connector document declares a delete the server will use: an
 * `account.delete`, and an enabled state to check it against. The same rule
 * as `capabilitiesForTarget` in `@syntra/connectors`.
 */
export function documentDeletes(document: Record<string, unknown> | null): boolean {
  const account = isRecord(document?.account) ? document.account : {};
  if (!isRecord(account.delete)) return false;
  if (isRecord(account.enabledWhen)) return true;
  const fields = isRecord(account.fields) ? Object.values(account.fields) : [];
  return fields.some((name) => typeof name === 'string' && ENABLED_SPELLINGS.has(name.toLowerCase()));
}

/** Whether this target, as the form has it, deletes accounts. */
export function deletesAccounts(form: Pick<Form, 'type' | 'documentJson' | 'deleteAccounts'>): boolean {
  if (DELETE_CAPABLE_TYPES.has(form.type)) return true;
  if (form.type === 'remote') return form.deleteAccounts;
  if (form.type === 'httpJson') return documentDeletes(parseDocument(form.documentJson));
  return false;
}

/**
 * The `deleteAfterDays` part of the ladder PATCH. A document or service
 * target that no longer declares a delete gets `null` (never), which the
 * server requires; other types that cannot delete send nothing.
 */
export function deleteAfterDaysPatch(
  form: Pick<Form, 'type' | 'documentJson' | 'deleteAccounts'>,
  deleteAfterDays: number | null | undefined,
): { deleteAfterDays?: number | null } {
  if (deletesAccounts(form)) return deleteAfterDays === undefined ? {} : { deleteAfterDays };
  return DELETE_DECLARED_TYPES.has(form.type) ? { deleteAfterDays: null } : {};
}

export const THRESHOLDS = [
  ['createAccountThresholdPercent', 'Accounts created'],
  ['disableAccountThresholdPercent', 'Accounts disabled'],
  ['archiveAccountThresholdPercent', 'Accounts archived'],
  ['deleteAccountThresholdPercent', 'Accounts deleted'],
  ['revokeEntitlementThresholdPercent', 'Entitlements revoked'],
  ['deactivateSyntraUserThresholdPercent', 'Syntra logins deactivated'],
  ['perEntitlementThresholdPercent', 'Holders of any one entitlement'],
  ['personPopulationDropPercent', 'Drop in the person population'],
] as const;

export const text = (value: unknown, fallback = '') =>
  typeof value === 'string' ? value : fallback;

/**
 * What to do about a skipped schedule, per the reason that was actually
 * recorded.
 *
 * `jobs.ts` writes three distinct reasons and they call for three different
 * things, so one sentence covering all of them is wrong for at least two:
 *
 * - `…is awaiting review (previewed|blocked)…` — there is a plan somebody has
 *   been asked to decide about. Reviewing it is what clears this.
 * - `…is still in progress (running|applying)…` — there is nothing to review.
 *   It clears when the run finishes, or after `STALE_RUN_MS`, at which point
 *   `previewProvisionRun` treats the row as the wreckage of a dead process and
 *   adopts it.
 * - `another run for target … is already in progress; this one did not start`
 *   — `recordSkip` on `ProvisionRunInFlightError`: two runs raced between the
 *   skip check and the create, and the partial unique index refused the second.
 *
 * Matched on the phrases `jobs.ts` and `run-service.ts` compose, not on the
 * status in the brackets, because the reason string is what the API returns and
 * the status is embedded in it.
 */
export function skipAdvice(reason: string | null): string {
  if (reason !== null && reason.includes('is awaiting review')) {
    // The server writes `run from 2026-08-01 03:00 UTC is awaiting review`
    // (older rows: an ISO timestamp).
    const from = /run from (.+?) is awaiting review/.exec(reason)?.[1];
    const iso = from?.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC$/, '$1T$2Z');
    const started = iso === undefined ? NaN : Date.parse(iso);
    return Number.isNaN(started)
      ? 'Skipped: a run is waiting for review. Apply or cancel it.'
      : `Skipped: the run from ${formatNow().dateTime(new Date(started))} is waiting for review. Apply or cancel it.`;
  }
  if (reason !== null && reason.includes('already in progress')) {
    return 'Skipped: another run started at the same time. Nothing to do.';
  }
  if (reason !== null && reason.includes('is still in progress')) {
    return 'Skipped: the previous run was still in progress. Clears when it finishes, or after 6 hours without progress.';
  }
  return 'Skipped: no reason recorded. Check this target’s runs.';
}

/** The position of `document` in an API error path, or -1. */
function documentSegment(path: string): number {
  const parts = path.split('.');
  return parts[0] === 'document' ? 0 : parts[0] === 'config' && parts[1] === 'document' ? 1 : -1;
}

/** Whether an API error path points inside the connector document. */
export function isDocumentPath(path: string): boolean {
  return documentSegment(path) !== -1;
}

/**
 * Schema errors inside the connector document, one per line, each with its
 * path in the document: `account.list.paging.style: Invalid input`.
 */
export function documentIssues(errors: { path?: string; message: string }[] | undefined): string | null {
  const lines = (errors ?? []).flatMap((issue) => {
    const path = issue.path ?? '';
    const at = documentSegment(path);
    if (at === -1) return [];
    const inner = path.split('.').slice(at + 1).join('.');
    return [inner === '' ? issue.message : `${inner}: ${issue.message}`];
  });
  return lines.length === 0 ? null : lines.join('\n');
}

/** What the vault credential is called for a document's `auth.type`. */
export function credentialLabel(document: Record<string, unknown> | null): string {
  const auth = document?.auth as { type?: unknown } | undefined;
  switch (auth?.type) {
    case 'basic':
      return 'Password';
    case 'header':
    case 'query':
      return 'API key';
    case 'oauth2':
      return 'Client secret';
    case 'google_service_account':
      return 'Service account key (JSON)';
    default:
      return 'API token';
  }
}

/**
 * Parses a connector document, or null.
 *
 * Used both to show a message under the box and to build the config, so the
 * form and the request can never disagree about whether the document is
 * readable.
 */
export function parseDocument(json: string): Record<string, unknown> | null {
  if (json.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * `deleteAfterDays` for a new target of `type`: 30 where the connector always
 * deletes, as the server does, and never where the target declares it.
 */
export function initialDeleteAfterDays(type: string): string {
  return DELETE_CAPABLE_TYPES.has(type) ? BLANK.deleteAfterDays : '';
}

export function formFrom(target: Target): Form {
  const config = target.config ?? {};
  const document = config.document as Record<string, unknown> | undefined;
  const auth = document?.auth as Record<string, unknown> | undefined;
  const tokenUrl = typeof auth?.tokenUrl === 'string' ? auth.tokenUrl : '';
  const url = text(config.url, BLANK.url);
  return {
    name: target.name,
    type:
      target.type === 'scim2'
        ? 'scim2'
        : target.type === 'httpJson'
          ? 'httpJson'
          : target.type === 'entraId'
            ? 'entraId'
            : target.type === 'remote'
              ? 'remote'
              : 'activeDirectory',
    documentKey: '',
    documentJson:
      config.document === undefined ? '' : JSON.stringify(config.document, null, 2),
    deleteAccounts: target.type === 'remote' && config.deleteAccounts === true,
    // The native connector stores these as plain config keys; the document
    // connector keeps them inside the document's OAuth block.
    entraTenantId:
      target.type === 'entraId'
        ? text(config.tenantId)
        : (tokenUrl.match(/login\.microsoftonline\.com\/([^/]+)\//i)?.[1] ?? ''),
    entraClientId:
      target.type === 'entraId'
        ? text(config.clientId)
        : typeof auth?.clientId === 'string'
          ? auth.clientId
          : '',
    entraCorrelationField: text(config.correlationField, BLANK.entraCorrelationField),
    entraUserPrincipalDomain:
      target.type === 'entraId' ? text(config.userPrincipalDomain) : '',
    entraRequireDirectMembership:
      target.type === 'entraId' && config.requireDirectMembership === true,
    baseUrl: text(config.baseUrl, BLANK.baseUrl),
    userResourcePath: text(config.userResourcePath, BLANK.userResourcePath),
    groupResourcePath: text(config.groupResourcePath, BLANK.groupResourcePath),
    url,
    tlsMode:
      config.tlsMode === 'starttls' || config.tlsMode === 'ldaps'
        ? config.tlsMode
        : url.trim().toLowerCase().startsWith('ldaps:')
          ? 'ldaps'
          : 'starttls',
    rejectUnauthorized: config.rejectUnauthorized !== false,
    bindDn: text(config.bindDn),
    // Never populated. The vault holds it, the API never returns it, and an
    // empty box on an edit form means "leave it alone".
    bindPassword: '',
    baseDn: text(config.baseDn),
    entitlementSearchBase: text(config.entitlementSearchBase),
    archiveContainer: text(config.archiveContainer),
    schedule: target.schedule ?? '',
    enabled: target.enabled,
    autoApply: target.autoApply,
    autoConfirmRenames: target.autoConfirmRenames ?? false,
    syncPassword: target.syncPassword ?? false,
    mirrorOrgUnits: target.mirrorOrgUnits ?? false,
    orgUnitRootDn: target.orgUnitRootDn ?? '',
    enforcementMode: target.enforcementMode,
    preHireDays: String(target.preHireDays),
    entitlementRevocationDelayDays: String(target.entitlementRevocationDelayDays),
    disableGraceDays: String(target.disableGraceDays),
    // Null means never, and an empty box is how "never" is typed.
    archiveAfterDays:
      target.archiveAfterDays === null ? '' : String(target.archiveAfterDays),
    deleteAfterDays:
      target.deleteAfterDays === undefined || target.deleteAfterDays === null
        ? ''
        : String(target.deleteAfterDays),
    reenableWithoutConfirmationDays: String(
      target.reenableWithoutConfirmationDays,
    ),
    renameEnabled: target.renameEnabled,
    createAccountThresholdPercent: String(target.createAccountThresholdPercent),
    disableAccountThresholdPercent: String(target.disableAccountThresholdPercent),
    archiveAccountThresholdPercent: String(target.archiveAccountThresholdPercent),
    deleteAccountThresholdPercent: String(target.deleteAccountThresholdPercent ?? 2),
    revokeEntitlementThresholdPercent: String(
      target.revokeEntitlementThresholdPercent,
    ),
    deactivateSyntraUserThresholdPercent: String(
      target.deactivateSyntraUserThresholdPercent,
    ),
    perEntitlementThresholdPercent: String(target.perEntitlementThresholdPercent),
    personPopulationDropPercent: String(target.personPopulationDropPercent),
    maxAttempts: String(target.maxAttempts ?? 3),
  };
}

export function configFromForm(
  form: Form,
  extraConfig: Record<string, unknown>,
): Record<string, unknown> {
  if (form.type === 'httpJson') {
    // Parsed here so a malformed document is a message under the box rather
    // than a 400 from a field the reader cannot see. `submit` checks the
    // same thing first and stops; this is the shape the server gets.
    const document = parseDocument(form.documentJson) ?? {};
    return {
      document: applyEntraOAuthValues(document, form.entraTenantId, form.entraClientId),
    };
  }
  if (form.type === 'remote') {
    // The service URL, the shared secret and deletes are all the console asks
    // for; `placesAccountsInContainers`, `naming` and the timeouts are carried
    // through from `extraConfig` and set over the API.
    // Absent is off: the server's default.
    return { ...extraConfig, baseUrl: form.baseUrl.trim(), ...(form.deleteAccounts ? { deleteAccounts: true } : {}) };
  }
  if (form.type === 'scim2') {
    return { ...extraConfig, baseUrl: form.baseUrl.trim(), userResourcePath: form.userResourcePath.trim(), groupResourcePath: form.groupResourcePath.trim() };
  }
  if (form.type === 'entraId') {
    // Lowercased: DNS is case-insensitive and the server accepts only the
    // lowercase spelling. Absent when blank, never `''`, which is refused.
    const domain = form.entraUserPrincipalDomain.trim().toLowerCase();
    return {
      ...extraConfig,
      tenantId: form.entraTenantId.trim(),
      clientId: form.entraClientId.trim(),
      correlationField: form.entraCorrelationField,
      ...(domain === '' ? {} : { userPrincipalDomain: domain }),
      // Absent when off: the connector's default.
      ...(form.entraRequireDirectMembership ? { requireDirectMembership: true } : {}),
    };
  }
  return {
    ...extraConfig,
    url: form.url.trim(),
    tlsMode: form.tlsMode,
    rejectUnauthorized: form.rejectUnauthorized,
    bindDn: form.bindDn.trim(),
    baseDn: form.baseDn.trim(),
    entitlementSearchBase: form.entitlementSearchBase.trim(),
    archiveContainer: form.archiveContainer.trim(),
  };
}

/**
 * The shipped Entra document deliberately contains placeholders: values that
 * identify a customer's directory must not be shipped in a shared document.
 * Replace only the two OAuth placeholders, never action templates such as
 * `{{anchor}}`, which belong to runtime provisioning.
 */
export function applyEntraOAuthValues(
  document: Record<string, unknown>,
  tenantId: string,
  clientId: string,
): Record<string, unknown> {
  const copy = structuredClone(document) as Record<string, unknown>;
  const auth = copy.auth;
  if (auth === null || typeof auth !== 'object' || Array.isArray(auth)) return copy;
  const oauth = auth as Record<string, unknown>;
  if (typeof oauth.tokenUrl === 'string' && oauth.tokenUrl.includes('{tenant}')) {
    oauth.tokenUrl = oauth.tokenUrl.replace('{tenant}', tenantId.trim());
  }
  if (oauth.clientId === '{clientId}') oauth.clientId = clientId.trim();
  return copy;
}

/**
 * The numbers, or the fields that are not one.
 *
 * Checked here rather than left to the server because a `PATCH` carrying
 * `NaN` serialises to `null` and comes back as a type error against a field
 * nobody typed in. Every one of these is a percentage or a day count that
 * the guard or the ladder reads.
 *
 * Pure: every bad field found this pass is returned in one map rather than
 * stopping at the first, so a form with three malformed thresholds can be
 * told about all three at once instead of one at a time as each is fixed in
 * turn. The caller merges `bad` into its own `invalid` state.
 */
export function validateNumbers(
  form: Form,
): { values: Record<string, number | null> } | { bad: Record<string, string> } {
  const values: Record<string, number | null> = {};
  const bad: Record<string, string> = {};
  const whole = (key: keyof Form, max: number) => {
    const raw = String(form[key]).trim();
    const value = Number(raw);
    if (raw === '' || !Number.isInteger(value) || value < 0 || value > max) {
      bad[key] = `a whole number between 0 and ${max}`;
      return;
    }
    values[key] = value;
  };

  for (const [key] of THRESHOLDS) {
    whole(key, 100);
  }
  for (const key of [
    'preHireDays',
    'entitlementRevocationDelayDays',
    'disableGraceDays',
    'reenableWithoutConfirmationDays',
  ] as const) {
    whole(key, key === 'preHireDays' ? 365 : 3650);
  }
  const attempts = Number(form.maxAttempts.trim());
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) {
    bad.maxAttempts = 'a whole number between 1 and 10';
  } else {
    values.maxAttempts = attempts;
  }
  // Blank is `null`, which is what "never archive" is stored as.
  const archive = form.archiveAfterDays.trim();
  if (archive === '') {
    values.archiveAfterDays = null;
  } else {
    const value = Number(archive);
    if (!Number.isInteger(value) || value < 0 || value > 3650) {
      bad.archiveAfterDays = 'a whole number of days, or blank for never';
    } else {
      values.archiveAfterDays = value;
    }
  }

  // Blank is `null`: never delete. Checked against the rungs it follows,
  // where those are valid; the server checks the same.
  const deletion = form.deleteAfterDays.trim();
  if (deletion === '') {
    values.deleteAfterDays = null;
  } else {
    const value = Number(deletion);
    if (!Number.isInteger(value) || value < 0 || value > 3650) {
      bad.deleteAfterDays = 'a whole number of days, or blank for never';
    } else if (typeof values.disableGraceDays === 'number' && value < values.disableGraceDays) {
      bad.deleteAfterDays = `at least ${values.disableGraceDays}, the disable grace days`;
    } else if (typeof values.archiveAfterDays === 'number' && value < values.archiveAfterDays) {
      bad.deleteAfterDays = `at least ${values.archiveAfterDays}, the archive days`;
    } else {
      values.deleteAfterDays = value;
    }
  }

  if (Object.keys(bad).length > 0) return { bad };
  return { values };
}
