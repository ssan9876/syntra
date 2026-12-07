/**
 * Accepting a Kerberos AP-REQ from an HTTP Negotiate header: the server half
 * of RFC 4120 section 3.2.3 and of the RFC 4121 initial context token.
 *
 * One leg only: the client's first token either completes the context here
 * or is refused. Every check that fails refuses; nothing is skipped because a
 * field was missing, and the order is chosen so that only authenticators that
 * verified are ever written to the replay cache.
 *
 * Deliberately not done:
 * - No PAC handling. Authorization data is never parsed or trusted, so the
 *   group memberships a ticket carries mean nothing to Syntra.
 * - No cross-realm tickets: the client's realm must be the service's realm.
 * - No delegation: a forwarded TGT inside the checksum is skipped, never kept.
 */
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { BerError } from './asn1.js';
import {
  ETYPE_AES128_CTS_HMAC_SHA1_96,
  decrypt,
  encrypt,
  etypeName,
  isAesEtype,
  keyLength,
  KerberosCryptoError,
  type AesEtype,
} from './crypto.js';
import {
  AP_OPTION_MUTUAL_REQUIRED,
  AP_OPTION_USE_SESSION_KEY,
  TICKET_FLAG_INVALID,
  encodeApRep,
  encodeEncApRepPart,
  parseApReq,
  parseAuthenticator,
  parseEncTicketPart,
  type PrincipalName,
} from './messages.js';
import { flagSet } from './asn1.js';
import { acceptCompletedToken, NegotiateError, parseNegotiateToken } from './spnego.js';

/** RFC 4120 section 7.5.1 key usages. */
export const KEY_USAGE_TICKET = 2;
export const KEY_USAGE_AP_REQ_AUTHENTICATOR = 11;
export const KEY_USAGE_AP_REP = 12;

/** RFC 4121 section 4.1.1. */
export const GSS_CHECKSUM_TYPE = 0x8003;
export const GSS_C_DELEG_FLAG = 1;
export const GSS_C_MUTUAL_FLAG = 2;
export const GSS_C_DCE_STYLE = 0x1000;

export const DEFAULT_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface ServiceKey {
  /** The keytab principal without the realm, e.g. `HTTP/sso.example.com`. */
  principal: string;
  realm: string;
  kvno: number;
  etype: AesEtype;
  key: Buffer;
}

export type KerberosRefusal =
  | 'malformed'
  | 'ntlm'
  | 'unsupported_mechanism'
  | 'too_large'
  | 'user_to_user'
  | 'wrong_realm'
  | 'wrong_service'
  | 'unsupported_enctype'
  | 'no_key'
  | 'decrypt_failed'
  | 'ticket_invalid'
  | 'ticket_not_yet_valid'
  | 'ticket_expired'
  | 'addressed_ticket'
  | 'client_mismatch'
  | 'clock_skew'
  | 'checksum_missing'
  | 'checksum_invalid'
  | 'dce_style'
  | 'channel_binding_mismatch'
  | 'replay';

export interface AcceptOptions {
  /** The service's realm, e.g. `CORP.EXAMPLE.COM`. Compared exactly. */
  realm: string;
  /** The service principal without the realm, e.g. `HTTP/sso.corp.example.com`. */
  servicePrincipal: string;
  keys: ServiceKey[];
  now: Date;
  clockSkewMs?: number;
  /**
   * Records a verified authenticator. Resolves false if the same key was
   * recorded before (a replay). The store must hold the key until `expiresAt`.
   */
  remember: (entry: { key: string; expiresAt: Date }) => Promise<boolean>;
  /**
   * The RFC 4121 `Bnd` value this connection should carry, when the caller
   * can compute it. Null or absent: the client's bindings cannot be checked,
   * and a non-zero value is reported as `unverified`.
   */
  channelBindings?: Buffer | null;
}

export interface KerberosClient {
  /** The client principal's components, e.g. `['jdoe']`. */
  name: string[];
  nameType: number;
  realm: string;
}

export type AcceptResult =
  | {
      ok: true;
      client: KerberosClient;
      /** For `WWW-Authenticate: Negotiate <base64>`, or null to send none. */
      responseToken: Buffer | null;
      mutual: boolean;
      channelBinding: 'none' | 'verified' | 'unverified';
      etype: AesEtype;
      kvno: number | null;
      /** Whether the ticket carried authorization data (a PAC). Never read. */
      authorizationDataIgnored: boolean;
    }
  | { ok: false; reason: KerberosRefusal; message: string };

class Refused extends Error {
  constructor(
    readonly reason: KerberosRefusal,
    message: string,
  ) {
    super(message);
  }
}

const refuse = (reason: KerberosRefusal, message: string): never => {
  throw new Refused(reason, message);
};

/** `HTTP/host` against a principal name; service and host compared without case. */
function sameService(name: PrincipalName, servicePrincipal: string): boolean {
  const wanted = servicePrincipal.split('/');
  if (wanted.length !== name.components.length) return false;
  return wanted.every((part, i) => part.toLowerCase() === name.components[i]!.toLowerCase());
}

function samePrincipal(a: PrincipalName, b: PrincipalName): boolean {
  return a.components.length === b.components.length && a.components.every((c, i) => c === b.components[i]);
}

function keyMatches(key: ServiceKey, options: AcceptOptions, etype: number, kvno: number | null): boolean {
  if (key.etype !== etype) return false;
  if (key.realm !== options.realm) return false;
  if (key.principal.toLowerCase() !== options.servicePrincipal.toLowerCase()) return false;
  if (kvno === null) return true;
  // A keytab entry without the 32-bit field carries only the low byte.
  return key.kvno === kvno || (key.kvno < 256 && key.kvno === kvno % 256);
}

export interface GssChecksum {
  bindings: Buffer;
  flags: number;
}

/** The RFC 4121 section 4.1.1 checksum field, bounds-checked. */
export function parseGssChecksum(buf: Buffer): GssChecksum {
  if (buf.length < 24) refuse('checksum_invalid', 'GSS checksum shorter than 24 bytes.');
  if (buf.readUInt32LE(0) !== 16) refuse('checksum_invalid', 'GSS checksum binding length is not 16.');
  const bindings = buf.subarray(4, 20);
  const flags = buf.readUInt32LE(20);
  let offset = 24;
  if (flags & GSS_C_DELEG_FLAG) {
    if (buf.length < offset + 4) refuse('checksum_invalid', 'GSS checksum delegation header truncated.');
    if (buf.readUInt16LE(offset) !== 1) refuse('checksum_invalid', 'GSS checksum DlgOpt is not 1.');
    const length = buf.readUInt16LE(offset + 2);
    offset += 4;
    if (buf.length < offset + length) refuse('checksum_invalid', 'GSS checksum delegation truncated.');
    // The forwarded credential is skipped. Syntra never uses delegation.
    offset += length;
  }
  // Extensions (RFC 4121 section 4.1.1.1): type and length, big-endian.
  while (offset < buf.length) {
    if (buf.length - offset < 8) refuse('checksum_invalid', 'GSS checksum extension truncated.');
    const length = buf.readUInt32BE(offset + 4);
    offset += 8;
    if (length > buf.length - offset) refuse('checksum_invalid', 'GSS checksum extension truncated.');
    offset += length;
  }
  return { bindings, flags };
}

function replayKey(client: KerberosClient, ctime: Date, cusec: number, cipher: Buffer): string {
  return createHash('sha256')
    .update(JSON.stringify([client.realm, client.name, ctime.getTime(), cusec]))
    .update(createHash('sha256').update(cipher).digest())
    .digest('hex');
}

async function accept(header: string, options: AcceptOptions): Promise<AcceptResult> {
  const skew = options.clockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;
  const now = options.now.getTime();

  const token = parseNegotiateToken(header);
  let apReq;
  try {
    apReq = parseApReq(token.apReq);
  } catch (error) {
    return refuse('malformed', `AP-REQ not parsed: ${(error as Error).message}.`);
  }

  if (flagSet(apReq.apOptions, AP_OPTION_USE_SESSION_KEY)) {
    refuse('user_to_user', 'User-to-user tickets are not supported.');
  }

  const { ticket } = apReq;
  if (ticket.realm !== options.realm) {
    refuse('wrong_realm', `Ticket is for realm ${ticket.realm}, not ${options.realm}.`);
  }
  if (!sameService(ticket.sname, options.servicePrincipal)) {
    refuse('wrong_service', `Ticket is for ${ticket.sname.components.join('/')}, not ${options.servicePrincipal}.`);
  }
  const etype = ticket.encPart.etype;
  if (!isAesEtype(etype)) {
    refuse(
      'unsupported_enctype',
      `Ticket uses ${etypeName(etype)}. Only AES is accepted; enable AES on the service account and create a new keytab.`,
    );
  }
  const aesEtype = etype as AesEtype;
  const candidates = options.keys.filter((k) => keyMatches(k, options, aesEtype, ticket.encPart.kvno));
  if (candidates.length === 0) {
    refuse(
      'no_key',
      `No ${etypeName(aesEtype)} key with version ${ticket.encPart.kvno ?? 'any'} for ${options.servicePrincipal}@${options.realm}. Upload a current keytab.`,
    );
  }

  let plain: Buffer | null = null;
  for (const key of candidates.slice(0, 16)) {
    try {
      plain = decrypt(key.key, KEY_USAGE_TICKET, ticket.encPart.cipher);
      break;
    } catch (error) {
      if (!(error instanceof KerberosCryptoError)) throw error;
    }
  }
  if (plain === null) {
    return refuse('decrypt_failed', 'Ticket did not decrypt with the uploaded keys. The keytab is out of date.');
  }

  let part;
  try {
    part = parseEncTicketPart(plain);
  } catch (error) {
    return refuse('malformed', `Ticket not parsed: ${(error as Error).message}.`);
  }

  if (!isAesEtype(part.key.keytype) || part.key.keyvalue.length !== keyLength(part.key.keytype)) {
    refuse('unsupported_enctype', `Ticket session key uses ${etypeName(part.key.keytype)}. Only AES is accepted.`);
  }
  if (flagSet(part.flags, TICKET_FLAG_INVALID)) refuse('ticket_invalid', 'Ticket is flagged invalid.');
  if (part.hasAddresses) refuse('addressed_ticket', 'Ticket is restricted to client addresses.');
  const start = (part.starttime ?? part.authtime).getTime();
  if (start - skew > now) refuse('ticket_not_yet_valid', 'Ticket is not valid yet.');
  if (part.endtime.getTime() + skew < now) refuse('ticket_expired', 'Ticket has expired.');
  if (part.crealm !== options.realm) {
    refuse('wrong_realm', `Client is from realm ${part.crealm}, not ${options.realm}.`);
  }

  const sessionKey = part.key.keyvalue;
  let authenticator;
  try {
    authenticator = parseAuthenticator(
      decrypt(sessionKey, KEY_USAGE_AP_REQ_AUTHENTICATOR, apReq.authenticator.cipher),
    );
  } catch (error) {
    if (error instanceof KerberosCryptoError) {
      return refuse('decrypt_failed', 'Authenticator did not decrypt with the ticket session key.');
    }
    return refuse('malformed', `Authenticator not parsed: ${(error as Error).message}.`);
  }
  if (apReq.authenticator.etype !== part.key.keytype) {
    refuse('malformed', 'Authenticator enctype differs from the session key.');
  }
  if (authenticator.crealm !== part.crealm || !samePrincipal(authenticator.cname, part.cname)) {
    refuse('client_mismatch', 'Authenticator client differs from the ticket client.');
  }
  const ctime = authenticator.ctime.getTime() + Math.floor(authenticator.cusec / 1000);
  if (Math.abs(ctime - now) > skew) refuse('clock_skew', 'Client clock differs by more than the allowed skew.');

  if (!authenticator.cksum) refuse('checksum_missing', 'Authenticator has no GSS checksum.');
  if (authenticator.cksum!.cksumtype !== GSS_CHECKSUM_TYPE) {
    refuse('checksum_invalid', `Authenticator checksum type ${authenticator.cksum!.cksumtype} is not the GSS type.`);
  }
  const gss = parseGssChecksum(authenticator.cksum!.checksum);
  if (gss.flags & GSS_C_DCE_STYLE) refuse('dce_style', 'DCE-style contexts are not supported.');

  let channelBinding: 'none' | 'verified' | 'unverified' = 'none';
  const zero = gss.bindings.every((b) => b === 0);
  if (options.channelBindings) {
    if (zero || !timingSafeEqual(gss.bindings, options.channelBindings)) {
      refuse('channel_binding_mismatch', 'Channel bindings do not match this connection.');
    }
    channelBinding = 'verified';
  } else if (!zero) {
    // RFC 4121 leaves bindings to the acceptor: one that supplies none cannot
    // check them. Reported, so the audit trail says so.
    channelBinding = 'unverified';
  }

  const client: KerberosClient = {
    name: part.cname.components,
    nameType: part.cname.nameType,
    realm: part.crealm,
  };

  // Last, after every cryptographic check: only authenticators that verified
  // take a place in the cache.
  const fresh = await options.remember({
    key: replayKey(client, authenticator.ctime, authenticator.cusec, apReq.authenticator.cipher),
    expiresAt: new Date(Math.max(ctime, now) + skew + 60_000),
  });
  if (!fresh) refuse('replay', 'Authenticator was already used.');

  const mutual = flagSet(apReq.apOptions, AP_OPTION_MUTUAL_REQUIRED) || (gss.flags & GSS_C_MUTUAL_FLAG) !== 0;
  let apRep: Buffer | null = null;
  if (mutual) {
    const encPart = encodeEncApRepPart({
      ctime: authenticator.ctime,
      cusec: authenticator.cusec,
      seqNumber: randomInt(0, 0x3fffffff),
    });
    apRep = encodeApRep({
      etype: part.key.keytype,
      kvno: null,
      cipher: encrypt(sessionKey, KEY_USAGE_AP_REP, encPart),
    });
  }

  return {
    ok: true,
    client,
    responseToken: acceptCompletedToken(token, apRep),
    mutual,
    channelBinding,
    etype: aesEtype,
    kvno: ticket.encPart.kvno,
    authorizationDataIgnored: part.hasAuthorizationData,
  };
}

/**
 * Validates the credential of an `Authorization: Negotiate` header.
 *
 * Never throws for anything the client sent: every refusal comes back as
 * `{ ok: false, reason, message }`, with a message fit for a log line and the
 * audit trail. It holds no ticket bytes and no key material.
 */
export async function acceptNegotiate(credential: string, options: AcceptOptions): Promise<AcceptResult> {
  try {
    return await accept(credential, options);
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason, message: error.message };
    if (error instanceof NegotiateError) {
      const messages: Record<NegotiateError['reason'], string> = {
        ntlm: 'Client sent NTLM. Only Kerberos is accepted.',
        malformed: 'Negotiate token not parsed.',
        unsupported_mechanism: 'Client did not offer Kerberos first.',
        too_large: 'Negotiate token is larger than 64 KiB.',
      };
      return { ok: false, reason: error.reason, message: messages[error.reason] };
    }
    if (error instanceof BerError || error instanceof KerberosCryptoError) {
      return { ok: false, reason: 'malformed', message: 'Negotiate token not parsed.' };
    }
    throw error;
  }
}

export { ETYPE_AES128_CTS_HMAC_SHA1_96 };
