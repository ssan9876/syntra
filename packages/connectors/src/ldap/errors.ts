import { ResultCodeError } from 'ldapts';

/**
 * What an LDAP failure was, before any caller decides what to do about it.
 *
 * One classifier for the Active Directory target and for password write-back,
 * which used to keep two lists of substrings that disagreed: the target
 * matched `attributeorvalueexists`, a name no ldapts class has, so a real
 * `TypeOrValueExistsError` on a grant was a permanent `rejected`.
 */
export type LdapFault =
  /** 68 entryAlreadyExists, 20 attributeOrValueExists. */
  | 'exists'
  /** 32 noSuchObject. */
  | 'no_such_object'
  /** 16 noSuchAttribute. */
  | 'no_such_attribute'
  /** 49 invalidCredentials. */
  | 'invalid_credentials'
  /** 50 insufficientAccessRights, 8 strongAuthRequired, 13, 48, 7. */
  | 'access'
  /** 19 constraintViolation, or AD's 0000052D password policy refusal. */
  | 'constraint'
  /** 53 unwillingToPerform. */
  | 'unwilling'
  /** 51 busy, 52 unavailable, 3 timeLimitExceeded. */
  | 'busy'
  /** 11 adminLimitExceeded. */
  | 'admin_limit'
  /** The connection: refused, reset, timed out, DNS, TLS. */
  | 'network'
  /** Any other LDAP result: a schema, syntax or naming violation. */
  | 'other_ldap'
  /** Not an Error at all, or one nothing here recognises. */
  | 'unknown';

const BY_CODE: ReadonlyMap<number, LdapFault> = new Map<number, LdapFault>([
  [68, 'exists'],
  [20, 'exists'],
  [32, 'no_such_object'],
  [16, 'no_such_attribute'],
  [49, 'invalid_credentials'],
  [50, 'access'],
  [8, 'access'],
  [13, 'access'],
  [48, 'access'],
  [7, 'access'],
  [19, 'constraint'],
  [53, 'unwilling'],
  [51, 'busy'],
  [52, 'busy'],
  [3, 'busy'],
  [11, 'admin_limit'],
]);

/**
 * ldapts class names, for an error that carries the name but is not an
 * instance: a wrapper that copied it, or a second copy of the library. The
 * older spellings are the ones other LDAP libraries use.
 */
const BY_NAME: ReadonlyMap<string, number> = new Map([
  ['alreadyexistserror', 68],
  ['entryalreadyexistserror', 68],
  ['typeorvalueexistserror', 20],
  ['attributeorvalueexistserror', 20],
  ['nosuchobjecterror', 32],
  ['nosuchattributeerror', 16],
  ['invalidcredentialserror', 49],
  ['insufficientaccesserror', 50],
  ['strongauthrequirederror', 8],
  ['confidentialityrequirederror', 13],
  ['inappropriateautherror', 48],
  ['constraintviolationerror', 19],
  ['unwillingtoperformerror', 53],
  ['busyerror', 51],
  ['unavailableerror', 52],
  ['timelimitexceedederror', 3],
  ['adminlimitexceedederror', 11],
  ['objectclassviolationerror', 65],
  ['namingviolationerror', 64],
  ['invalidsyntaxerror', 21],
  ['invaliddnsyntaxerror', 34],
  ['undefinedtypeerror', 17],
  ['notallowedonnonleaferror', 66],
]);

/** Node and OpenSSL codes of a connection that failed before LDAP answered. */
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_SOCKET_CLOSED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
]);

/** The same failures as they read in a message, for an error with no code. */
const NETWORK_TEXT =
  /timeout|timed out|socket hang up|socket closed|connection closed|econnreset|econnrefused|econnaborted|etimedout|epipe|enotfound|eai_again|ehostunreach|enetunreach|certificate|self[- ]signed|cert_|depth_zero/;

/**
 * Classifies an LDAP failure: the ldapts result code first, then the Node
 * error code, then the class name, then the message.
 */
export function ldapFault(cause: unknown): LdapFault {
  if (!(cause instanceof Error)) return 'unknown';

  if (cause instanceof ResultCodeError) return BY_CODE.get(cause.code) ?? 'other_ldap';

  const code = (cause as { code?: unknown }).code;
  if (typeof code === 'string' && (NETWORK_CODES.has(code) || code.startsWith('ERR_TLS_'))) return 'network';

  const named = BY_NAME.get(cause.name.toLowerCase());
  if (named !== undefined) return BY_CODE.get(named) ?? 'other_ldap';

  const text = cause.message.toLowerCase();
  // Samba's own duplicate-name diagnostic, as some wrappers pass it on.
  if (text.includes('already in use')) return 'exists';
  // AD's password policy refusal, whatever result code it arrives under.
  if (text.includes('0000052d')) return 'constraint';
  if (NETWORK_TEXT.test(text)) return 'network';
  return 'unknown';
}
