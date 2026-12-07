/**
 * The Kerberos V5 messages an HTTP acceptor reads and writes (RFC 4120
 * section 5): the AP-REQ with its Ticket and Authenticator, and the AP-REP.
 *
 * Parsing is strict and bounded; see `asn1.ts`. The encoders are the inverse,
 * used for the AP-REP and by tests that build tickets with a known key.
 */
import {
  BerError,
  application,
  bitString,
  checksum,
  constructed,
  encodeEncryptedData,
  encodeEncryptionKey,
  encodeFlags,
  encodeInteger,
  encodeKerberosString,
  encodeKerberosTime,
  encodeOctets,
  encodePrincipalName,
  encodeUInt32,
  encryptedData,
  encryptionKey,
  fields,
  int32,
  kerberosString,
  kerberosTime,
  principalName,
  readWhole,
  required,
  seq,
  tlv,
  uint32,
  want,
  TAG_SEQUENCE,
  type Checksum,
  type EncryptedData,
  type EncryptionKey,
  type PrincipalName,
} from './asn1.js';

export type { Checksum, EncryptedData, EncryptionKey, PrincipalName };

export const KRB_AP_REQ = 14;
export const KRB_AP_REP = 15;

/** APOptions bit numbers. */
export const AP_OPTION_USE_SESSION_KEY = 1;
export const AP_OPTION_MUTUAL_REQUIRED = 2;

/** TicketFlags bit numbers this acceptor reads. */
export const TICKET_FLAG_INVALID = 7;

export interface Ticket {
  realm: string;
  sname: PrincipalName;
  encPart: EncryptedData;
}

export interface ApReq {
  apOptions: Buffer;
  ticket: Ticket;
  authenticator: EncryptedData;
}

export interface EncTicketPart {
  flags: Buffer;
  key: EncryptionKey;
  crealm: string;
  cname: PrincipalName;
  authtime: Date;
  starttime: Date | null;
  endtime: Date;
  renewTill: Date | null;
  /** Whether the ticket names client addresses. Their content is not kept. */
  hasAddresses: boolean;
  /** Whether authorization data (a PAC, for one) is present. Never parsed. */
  hasAuthorizationData: boolean;
}

export interface Authenticator {
  crealm: string;
  cname: PrincipalName;
  cksum: Checksum | null;
  cusec: number;
  ctime: Date;
  subkey: EncryptionKey | null;
  seqNumber: number | null;
}

function pvno(el: Parameters<typeof int32>[0], what: string): void {
  if (int32(el, what) !== 5) throw new BerError(`${what} is not 5`);
}

function realmOf(el: Parameters<typeof kerberosString>[0], what: string): string {
  const realm = kerberosString(el, what);
  if (realm === '') throw new BerError(`${what} is empty`);
  return realm;
}

export function parseTicket(el: Parameters<typeof want>[0]): Ticket {
  want(el, application(1), 'Ticket');
  const inner = readWhole(el!.content, TAG_SEQUENCE, 'Ticket body');
  const f = fields(inner, 4, 'Ticket');
  pvno(required(f, 0, 'tkt-vno'), 'tkt-vno');
  return {
    realm: realmOf(required(f, 1, 'Ticket realm'), 'Ticket realm'),
    sname: principalName(required(f, 2, 'sname'), 'sname'),
    encPart: encryptedData(required(f, 3, 'Ticket enc-part'), 'Ticket enc-part'),
  };
}

/** Parses a DER AP-REQ, the bytes after the GSS-API token header. */
export function parseApReq(buf: Buffer): ApReq {
  const outer = readWhole(buf, application(KRB_AP_REQ), 'AP-REQ');
  const inner = readWhole(outer.content, TAG_SEQUENCE, 'AP-REQ body');
  const f = fields(inner, 5, 'AP-REQ');
  pvno(required(f, 0, 'pvno'), 'pvno');
  if (int32(required(f, 1, 'msg-type'), 'msg-type') !== KRB_AP_REQ) {
    throw new BerError('msg-type is not AP-REQ');
  }
  return {
    apOptions: bitString(required(f, 2, 'ap-options'), 'ap-options'),
    ticket: parseTicket(required(f, 3, 'ticket')),
    authenticator: encryptedData(required(f, 4, 'authenticator'), 'authenticator'),
  };
}

export function parseEncTicketPart(buf: Buffer): EncTicketPart {
  const outer = readWhole(buf, application(3), 'EncTicketPart');
  const inner = readWhole(outer.content, TAG_SEQUENCE, 'EncTicketPart body');
  const f = fields(inner, 11, 'EncTicketPart');
  const start = f.get(6);
  const renew = f.get(8);
  // `transited` [4] is required by the syntax and deliberately not
  // interpreted: the acceptor refuses any client realm other than its own, so
  // there is no cross-realm path to check.
  required(f, 4, 'transited');
  return {
    flags: bitString(required(f, 0, 'ticket flags'), 'ticket flags'),
    key: encryptionKey(required(f, 1, 'session key'), 'session key'),
    crealm: realmOf(required(f, 2, 'crealm'), 'crealm'),
    cname: principalName(required(f, 3, 'cname'), 'cname'),
    authtime: kerberosTime(required(f, 5, 'authtime'), 'authtime'),
    starttime: start ? kerberosTime(start, 'starttime') : null,
    endtime: kerberosTime(required(f, 7, 'endtime'), 'endtime'),
    renewTill: renew ? kerberosTime(renew, 'renew-till') : null,
    hasAddresses: f.has(9),
    hasAuthorizationData: f.has(10),
  };
}

export function parseAuthenticator(buf: Buffer): Authenticator {
  const outer = readWhole(buf, application(2), 'Authenticator');
  const inner = readWhole(outer.content, TAG_SEQUENCE, 'Authenticator body');
  const f = fields(inner, 9, 'Authenticator');
  pvno(required(f, 0, 'authenticator-vno'), 'authenticator-vno');
  const cksum = f.get(3);
  const subkey = f.get(6);
  const seqNumber = f.get(7);
  const cusec = int32(required(f, 4, 'cusec'), 'cusec');
  if (cusec < 0 || cusec > 999999) throw new BerError('cusec out of range');
  return {
    crealm: realmOf(required(f, 1, 'Authenticator crealm'), 'Authenticator crealm'),
    cname: principalName(required(f, 2, 'Authenticator cname'), 'Authenticator cname'),
    cksum: cksum ? checksum(cksum, 'Authenticator cksum') : null,
    cusec,
    ctime: kerberosTime(required(f, 5, 'ctime'), 'ctime'),
    subkey: subkey ? encryptionKey(subkey, 'subkey') : null,
    seqNumber: seqNumber ? uint32(seqNumber, 'seq-number') : null,
  };
}

// ---------------------------------------------------------------- encoding

export function encodeTicket(ticket: Ticket): Buffer {
  return tlv(
    application(1),
    seq([
      [0, encodeInteger(5)],
      [1, encodeKerberosString(ticket.realm)],
      [2, encodePrincipalName(ticket.sname)],
      [3, encodeEncryptedData(ticket.encPart)],
    ]),
  );
}

export function encodeApReq(req: { apOptionBits: number[]; ticket: Ticket; authenticator: EncryptedData }): Buffer {
  return tlv(
    application(KRB_AP_REQ),
    seq([
      [0, encodeInteger(5)],
      [1, encodeInteger(KRB_AP_REQ)],
      [2, encodeFlags(req.apOptionBits)],
      [3, encodeTicket(req.ticket)],
      [4, encodeEncryptedData(req.authenticator)],
    ]),
  );
}

export interface EncTicketPartInput {
  flagBits: number[];
  key: EncryptionKey;
  crealm: string;
  cname: PrincipalName;
  authtime: Date;
  starttime?: Date | undefined;
  endtime: Date;
  /** Raw DER for authorization-data, e.g. a fake PAC container. */
  authorizationData?: Buffer | undefined;
  /** Raw DER for caddr. */
  addresses?: Buffer | undefined;
}

export function encodeEncTicketPart(part: EncTicketPartInput): Buffer {
  return tlv(
    application(3),
    seq([
      [0, encodeFlags(part.flagBits)],
      [1, encodeEncryptionKey(part.key)],
      [2, encodeKerberosString(part.crealm)],
      [3, encodePrincipalName(part.cname)],
      // TransitedEncoding with an empty contents: no realms crossed.
      [4, seq([[0, encodeInteger(1)], [1, encodeOctets(Buffer.alloc(0))]])],
      [5, encodeKerberosTime(part.authtime)],
      part.starttime ? [6, encodeKerberosTime(part.starttime)] : null,
      [7, encodeKerberosTime(part.endtime)],
      part.addresses ? [9, part.addresses] : null,
      part.authorizationData ? [10, part.authorizationData] : null,
    ]),
  );
}

export interface AuthenticatorInput {
  crealm: string;
  cname: PrincipalName;
  cksum?: Checksum | undefined;
  cusec: number;
  ctime: Date;
  subkey?: EncryptionKey | undefined;
  seqNumber?: number | undefined;
}

export function encodeAuthenticator(auth: AuthenticatorInput): Buffer {
  return tlv(
    application(2),
    seq([
      [0, encodeInteger(5)],
      [1, encodeKerberosString(auth.crealm)],
      [2, encodePrincipalName(auth.cname)],
      auth.cksum
        ? [3, seq([[0, encodeInteger(auth.cksum.cksumtype)], [1, encodeOctets(auth.cksum.checksum)]])]
        : null,
      [4, encodeInteger(auth.cusec)],
      [5, encodeKerberosTime(auth.ctime)],
      auth.subkey ? [6, encodeEncryptionKey(auth.subkey)] : null,
      auth.seqNumber === undefined ? null : [7, encodeUInt32(auth.seqNumber)],
    ]),
  );
}

/** EncAPRepPart, RFC 4120 section 5.5.2: the client's own time, echoed. */
export function encodeEncApRepPart(part: { ctime: Date; cusec: number; seqNumber: number | null }): Buffer {
  return tlv(
    application(27),
    seq([
      [0, encodeKerberosTime(part.ctime)],
      [1, encodeInteger(part.cusec)],
      part.seqNumber === null ? null : [3, encodeUInt32(part.seqNumber)],
    ]),
  );
}

export function encodeApRep(encPart: EncryptedData): Buffer {
  return tlv(
    application(KRB_AP_REP),
    seq([
      [0, encodeInteger(5)],
      [1, encodeInteger(KRB_AP_REP)],
      [2, encodeEncryptedData(encPart)],
    ]),
  );
}

export interface EncApRepPart {
  ctime: Date;
  cusec: number;
  seqNumber: number | null;
}

/** Parses an AP-REP and its encrypted part, for tests that play the client. */
export function parseApRep(buf: Buffer): EncryptedData {
  const outer = readWhole(buf, application(KRB_AP_REP), 'AP-REP');
  const inner = readWhole(outer.content, TAG_SEQUENCE, 'AP-REP body');
  const f = fields(inner, 3, 'AP-REP');
  pvno(required(f, 0, 'pvno'), 'pvno');
  if (int32(required(f, 1, 'msg-type'), 'msg-type') !== KRB_AP_REP) throw new BerError('not an AP-REP');
  return encryptedData(required(f, 2, 'enc-part'), 'enc-part');
}

export function parseEncApRepPart(buf: Buffer): EncApRepPart {
  const outer = readWhole(buf, application(27), 'EncAPRepPart');
  const inner = readWhole(outer.content, TAG_SEQUENCE, 'EncAPRepPart body');
  const f = fields(inner, 4, 'EncAPRepPart');
  const s = f.get(3);
  return {
    ctime: kerberosTime(required(f, 0, 'ctime'), 'ctime'),
    cusec: int32(required(f, 1, 'cusec'), 'cusec'),
    seqNumber: s ? uint32(s, 'seq-number') : null,
  };
}

export { constructed };
