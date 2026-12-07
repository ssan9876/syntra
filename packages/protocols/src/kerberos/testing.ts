/**
 * A pocket KDC and browser, for tests: builds the `Authorization: Negotiate`
 * credential a domain-joined browser would send, from a service key the test
 * chose. Never imported by production code.
 */
import { randomBytes } from 'node:crypto';
import { encrypt, keyLength, type AesEtype } from './crypto.js';
import {
  AP_OPTION_MUTUAL_REQUIRED,
  encodeApReq,
  encodeAuthenticator,
  encodeEncTicketPart,
  type Checksum,
} from './messages.js';
import { krb5ApReqToken, spnegoInitToken } from './spnego.js';
import { GSS_CHECKSUM_TYPE, GSS_C_MUTUAL_FLAG, KEY_USAGE_AP_REQ_AUTHENTICATOR, KEY_USAGE_TICKET } from './acceptor.js';

export interface TestTicketOptions {
  serviceKey: Buffer;
  etype?: AesEtype;
  kvno?: number | null;
  realm: string;
  servicePrincipal: string;
  client: string;
  clientRealm?: string;
  clientNameType?: number;
  authenticatorClient?: string;
  now?: Date;
  authtime?: Date;
  endtime?: Date;
  ctime?: Date;
  cusec?: number;
  flagBits?: number[];
  mutual?: boolean;
  gssFlags?: number;
  bindings?: Buffer;
  checksum?: Checksum | null;
  sessionEtype?: number;
  /** Override the enc-part etype on the wire (the cipher stays AES). */
  wireEtype?: number;
  spnego?: boolean;
  authorizationData?: Buffer;
  addresses?: Buffer;
}

export function gssChecksum(flags: number, bindings: Buffer = Buffer.alloc(16)): Checksum {
  const body = Buffer.alloc(24);
  body.writeUInt32LE(16, 0);
  bindings.copy(body, 4);
  body.writeUInt32LE(flags, 20);
  return { cksumtype: GSS_CHECKSUM_TYPE, checksum: body };
}

/** The base64 credential, and the session key so a test can read the AP-REP. */
export function buildNegotiateCredential(options: TestTicketOptions): { credential: string; sessionKey: Buffer; ctime: Date; cusec: number } {
  const etype = options.etype ?? 18;
  const now = options.now ?? new Date();
  const sessionEtype = (options.sessionEtype ?? etype) as AesEtype;
  const sessionKey = randomBytes(keyLength(sessionEtype === 17 || sessionEtype === 18 ? sessionEtype : 18));
  const cname = { nameType: options.clientNameType ?? 1, components: options.client.split('/') };
  const crealm = options.clientRealm ?? options.realm;
  const part = encodeEncTicketPart({
    flagBits: options.flagBits ?? [1, 8, 15],
    key: { keytype: sessionEtype, keyvalue: sessionKey },
    crealm,
    cname,
    authtime: options.authtime ?? new Date(now.getTime() - 60_000),
    endtime: options.endtime ?? new Date(now.getTime() + 10 * 3600_000),
    authorizationData: options.authorizationData,
    addresses: options.addresses,
  });
  const ctime = options.ctime ?? new Date(Math.floor(now.getTime() / 1000) * 1000);
  const cusec = options.cusec ?? Math.floor(Math.random() * 1_000_000);
  const mutual = options.mutual ?? true;
  const authenticator = encodeAuthenticator({
    crealm,
    cname: options.authenticatorClient
      ? { nameType: cname.nameType, components: options.authenticatorClient.split('/') }
      : cname,
    cksum:
      options.checksum === null
        ? undefined
        : (options.checksum ?? gssChecksum(options.gssFlags ?? (mutual ? GSS_C_MUTUAL_FLAG : 0), options.bindings)),
    cusec,
    ctime,
    seqNumber: 12345,
  });
  const kvno = options.kvno === undefined ? 3 : options.kvno;
  const apReq = encodeApReq({
    apOptionBits: mutual ? [AP_OPTION_MUTUAL_REQUIRED] : [],
    ticket: {
      realm: options.realm,
      sname: { nameType: 2, components: options.servicePrincipal.split('/') },
      encPart: { etype: options.wireEtype ?? etype, kvno, cipher: encrypt(options.serviceKey, KEY_USAGE_TICKET, part) },
    },
    authenticator: { etype: sessionEtype, kvno: null, cipher: encrypt(sessionKey, KEY_USAGE_AP_REQ_AUTHENTICATOR, authenticator) },
  });
  const krb5 = krb5ApReqToken(apReq);
  const token = options.spnego === false ? krb5 : spnegoInitToken(krb5);
  return { credential: token.toString('base64'), sessionKey, ctime, cusec };
}

export { writeKeytab } from './keytab.js';
