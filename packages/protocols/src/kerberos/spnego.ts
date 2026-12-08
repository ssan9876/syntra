/**
 * The token an HTTP `Authorization: Negotiate <base64>` header carries
 * (RFC 4559): a GSS-API initial context token (RFC 2743 section 3.1), which
 * is either SPNEGO (RFC 4178) wrapping a Kerberos token, or the Kerberos token
 * itself (RFC 4121 section 4.1).
 *
 * Only the first leg is supported. Syntra answers with accept-completed or
 * refuses; it never continues a negotiation, so a client offering NTLM first
 * (or only) is refused and the browser stays on the sign-in page.
 */
import {
  BerError,
  application,
  constructed,
  context,
  fields,
  octets,
  readElement,
  readWhole,
  tlv,
  want,
  TAG_ENUMERATED,
  TAG_OID,
  TAG_SEQUENCE,
} from './asn1.js';

const oid = (hex: string) => Buffer.from(hex, 'hex');

/** 1.3.6.1.5.5.2 */
export const OID_SPNEGO = oid('2b0601050502');
/** 1.2.840.113554.1.2.2 */
export const OID_KRB5 = oid('2a864886f712010202');
/** 1.2.840.48018.1.2.2, which Windows sends in place of the one above. */
export const OID_MS_KRB5 = oid('2a864882f712010202');
/** 1.3.6.1.4.1.311.2.2.10 */
export const OID_NTLM = oid('2b06010401823702020a');

/** The largest Negotiate token accepted, decoded. A big PAC is ~12 KiB. */
export const MAX_TOKEN_BYTES = 64 * 1024;

/** RFC 4121 TOK_ID values. */
const TOK_AP_REQ = Buffer.from([0x01, 0x00]);
const TOK_AP_REP = Buffer.from([0x02, 0x00]);

const NTLMSSP = Buffer.from('NTLMSSP\0', 'ascii');

export type NegotiateRefusal = 'malformed' | 'ntlm' | 'unsupported_mechanism' | 'too_large';

export class NegotiateError extends Error {
  override readonly name = 'NegotiateError';
  constructor(
    readonly reason: NegotiateRefusal,
    message: string,
  ) {
    super(message);
  }
}

export interface NegotiateToken {
  /** True when the client wrapped the Kerberos token in SPNEGO. */
  spnego: boolean;
  /** The mechanism OID the client named for Kerberos, echoed in the reply. */
  mech: Buffer;
  /** The DER AP-REQ. */
  apReq: Buffer;
}

const isKrb5 = (mech: Buffer) => mech.equals(OID_KRB5) || mech.equals(OID_MS_KRB5);

/** Splits `[APPLICATION 0] { OID, inner }`. */
function gssFrame(buf: Buffer): { mech: Buffer; inner: Buffer } {
  const frame = readWhole(buf, application(0), 'GSS-API token');
  const mechEl = readElement(frame.content, 0);
  want(mechEl, TAG_OID, 'GSS-API mechanism');
  if (mechEl.content.length > 32) throw new BerError('mechanism OID too long');
  return { mech: mechEl.content, inner: frame.content.subarray(mechEl.end) };
}

/** The AP-REQ inside an RFC 4121 initial context token. */
function krb5ApReq(buf: Buffer): { mech: Buffer; apReq: Buffer } {
  const { mech, inner } = gssFrame(buf);
  if (!isKrb5(mech)) {
    throw new NegotiateError('unsupported_mechanism', 'Inner token is not Kerberos.');
  }
  if (inner.length < 2 || !inner.subarray(0, 2).equals(TOK_AP_REQ)) {
    throw new NegotiateError('malformed', 'Kerberos token is not an AP-REQ.');
  }
  return { mech, apReq: inner.subarray(2) };
}

/**
 * Reads the base64 credential of an `Authorization: Negotiate` header.
 *
 * Throws `NegotiateError` with reason `ntlm` for a raw NTLM message or a
 * SPNEGO offer whose preferred mechanism is not Kerberos; with `malformed`
 * for anything that does not parse.
 */
export function parseNegotiateToken(base64: string): NegotiateToken {
  if (base64.length > Math.ceil((MAX_TOKEN_BYTES * 4) / 3) + 4) {
    throw new NegotiateError('too_large', 'Negotiate token too large.');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new NegotiateError('malformed', 'Negotiate token is not base64.');
  }
  const token = Buffer.from(base64, 'base64');
  if (token.subarray(0, NTLMSSP.length).equals(NTLMSSP)) {
    throw new NegotiateError('ntlm', 'NTLM is not supported.');
  }
  try {
    const { mech, inner } = gssFrame(token);
    if (isKrb5(mech)) {
      // A bare Kerberos token, which some non-browser clients send.
      const { apReq } = krb5ApReq(token);
      return { spnego: false, mech, apReq };
    }
    if (!mech.equals(OID_SPNEGO)) {
      throw new NegotiateError('unsupported_mechanism', 'Unknown GSS-API mechanism.');
    }
    // NegotiationToken ::= CHOICE { negTokenInit [0], negTokenResp [1] }.
    const choice = readWhole(inner, context(0), 'NegTokenInit');
    const init = readWhole(choice.content, TAG_SEQUENCE, 'NegTokenInit body');
    const f = fields(init, 4, 'NegTokenInit');
    const mechTypes = f.get(0);
    if (!mechTypes) throw new BerError('NegTokenInit without mechTypes');
    want(mechTypes, TAG_SEQUENCE, 'mechTypes');
    let first: Buffer | null = null;
    // Only the first entry matters: the optimistic token is for it, and a
    // client preferring something else gets refused rather than renegotiated.
    if (mechTypes.content.length > 0) {
      const firstEl = readElement(mechTypes.content, 0);
      want(firstEl, TAG_OID, 'mechType');
      first = firstEl.content;
    }
    if (first === null) throw new BerError('empty mechTypes');
    if (first.equals(OID_NTLM)) throw new NegotiateError('ntlm', 'Client prefers NTLM.');
    if (!isKrb5(first)) {
      throw new NegotiateError('unsupported_mechanism', 'Client does not prefer Kerberos.');
    }
    const mechToken = f.get(2);
    if (!mechToken) {
      throw new NegotiateError('unsupported_mechanism', 'SPNEGO offer carries no Kerberos token.');
    }
    const { apReq } = krb5ApReq(octets(mechToken, 'mechToken', MAX_TOKEN_BYTES));
    return { spnego: true, mech: first, apReq };
  } catch (error) {
    if (error instanceof NegotiateError) throw error;
    throw new NegotiateError('malformed', error instanceof Error ? error.message : 'Malformed token.');
  }
}

/** Wraps a DER AP-REP as an RFC 4121 token. */
export function krb5ApRepToken(apRep: Buffer): Buffer {
  return tlv(application(0), Buffer.concat([tlv(TAG_OID, OID_KRB5), TOK_AP_REP, apRep]));
}

/** Wraps a DER AP-REQ as an RFC 4121 token. For tests and clients. */
export function krb5ApReqToken(apReq: Buffer, mech: Buffer = OID_KRB5): Buffer {
  return tlv(application(0), Buffer.concat([tlv(TAG_OID, mech), TOK_AP_REQ, apReq]));
}

/**
 * The reply token for a completed context: the AP-REP in a SPNEGO
 * NegTokenResp, or bare when the client spoke bare Kerberos. Null `apRep`
 * means no mutual authentication was asked for; a SPNEGO client still gets
 * accept-completed, a bare one gets nothing.
 */
export function acceptCompletedToken(
  request: Pick<NegotiateToken, 'spnego' | 'mech'>,
  apRep: Buffer | null,
): Buffer | null {
  const inner = apRep === null ? null : krb5ApRepToken(apRep);
  if (!request.spnego) return inner;
  return tlv(
    context(1),
    constructed(TAG_SEQUENCE, [
      tlv(context(0), tlv(TAG_ENUMERATED, Buffer.from([0]))),
      tlv(context(1), tlv(TAG_OID, request.mech)),
      ...(inner === null ? [] : [tlv(context(2), tlv(0x04, inner))]),
    ]),
  );
}

/** A SPNEGO NegTokenInit offering Kerberos, for tests that play the browser. */
export function spnegoInitToken(krb5Token: Buffer, mechs: Buffer[] = [OID_MS_KRB5, OID_KRB5, OID_NTLM]): Buffer {
  const init = tlv(
    context(0),
    constructed(TAG_SEQUENCE, [
      tlv(context(0), constructed(TAG_SEQUENCE, mechs.map((m) => tlv(TAG_OID, m)))),
      tlv(context(2), tlv(0x04, krb5Token)),
    ]),
  );
  return tlv(application(0), Buffer.concat([tlv(TAG_OID, OID_SPNEGO), init]));
}
