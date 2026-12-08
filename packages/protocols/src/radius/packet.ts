/**
 * RADIUS packets (RFC 2865), authentication only, with the Message-Authenticator
 * of RFC 2869 / RFC 3579.
 *
 * Decoding is strict: a packet whose length field disagrees with the datagram,
 * an attribute that overruns the packet or has a length below 2, a
 * User-Password that is not 16 to 128 octets in steps of 16, or a
 * Message-Authenticator that is not exactly 16 octets or appears twice is an
 * error, and the caller drops the datagram without answering.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const RadiusCode = {
  accessRequest: 1,
  accessAccept: 2,
  accessReject: 3,
  accountingRequest: 4,
  accountingResponse: 5,
  accessChallenge: 11,
  statusServer: 12,
} as const;
export type RadiusCodeValue = (typeof RadiusCode)[keyof typeof RadiusCode];

export const Attr = {
  userName: 1,
  userPassword: 2,
  chapPassword: 3,
  nasIpAddress: 4,
  nasPort: 5,
  serviceType: 6,
  filterId: 11,
  replyMessage: 18,
  state: 24,
  class: 25,
  vendorSpecific: 26,
  sessionTimeout: 27,
  calledStationId: 30,
  callingStationId: 31,
  nasIdentifier: 32,
  proxyState: 33,
  chapChallenge: 60,
  nasPortType: 61,
  eapMessage: 79,
  messageAuthenticator: 80,
  nasIpv6Address: 95,
} as const;

/** Microsoft's vendor id, under which MS-CHAP travels. */
export const VENDOR_MICROSOFT = 311;

export const MIN_PACKET = 20;
export const MAX_PACKET = 4096;
const AUTH_LEN = 16;
const MAX_ATTRIBUTE_VALUE = 253;

export class RadiusDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RadiusDecodeError';
  }
}

export interface RadiusAttribute {
  type: number;
  value: Buffer;
}

export interface RadiusPacket {
  code: number;
  identifier: number;
  /** The Request Authenticator of a request, the Response Authenticator of a response. */
  authenticator: Buffer;
  attributes: RadiusAttribute[];
  /** Exactly `length` octets of the datagram: what the authenticators are computed over. */
  raw: Buffer;
}

/** Decodes one datagram. Throws RadiusDecodeError on anything malformed. */
export function decodePacket(datagram: Buffer): RadiusPacket {
  if (datagram.length < MIN_PACKET) throw new RadiusDecodeError(`datagram of ${datagram.length} octets is shorter than 20`);
  const length = datagram.readUInt16BE(2);
  if (length < MIN_PACKET || length > MAX_PACKET) throw new RadiusDecodeError(`length field ${length} outside 20..4096`);
  // Octets past the length field are padding (RFC 2865 section 3); fewer are an error.
  if (datagram.length < length) throw new RadiusDecodeError(`length field ${length} exceeds the ${datagram.length} octets received`);
  const raw = Buffer.from(datagram.subarray(0, length));
  const attributes: RadiusAttribute[] = [];
  let offset = MIN_PACKET;
  while (offset < length) {
    if (offset + 2 > length) throw new RadiusDecodeError(`attribute header at ${offset} overruns the packet`);
    const type = raw[offset]!;
    const attrLength = raw[offset + 1]!;
    if (attrLength < 2) throw new RadiusDecodeError(`attribute ${type} has length ${attrLength}`);
    if (offset + attrLength > length) throw new RadiusDecodeError(`attribute ${type} overruns the packet`);
    attributes.push({ type, value: raw.subarray(offset + 2, offset + attrLength) });
    offset += attrLength;
  }
  const packet: RadiusPacket = {
    code: raw[0]!,
    identifier: raw[1]!,
    authenticator: raw.subarray(4, 4 + AUTH_LEN),
    attributes,
    raw,
  };
  validateAttributes(packet);
  return packet;
}

function validateAttributes(packet: RadiusPacket): void {
  let messageAuthenticators = 0;
  for (const attr of packet.attributes) {
    switch (attr.type) {
      case Attr.messageAuthenticator:
        messageAuthenticators += 1;
        if (attr.value.length !== AUTH_LEN) throw new RadiusDecodeError('Message-Authenticator is not 16 octets');
        break;
      case Attr.userPassword:
        if (attr.value.length < 16 || attr.value.length > 128 || attr.value.length % 16 !== 0) {
          throw new RadiusDecodeError(`User-Password of ${attr.value.length} octets`);
        }
        break;
      case Attr.userName:
      case Attr.state:
      case Attr.nasIdentifier:
      case Attr.calledStationId:
      case Attr.callingStationId:
        if (attr.value.length === 0) throw new RadiusDecodeError(`attribute ${attr.type} is empty`);
        break;
      case Attr.nasIpAddress:
        if (attr.value.length !== 4) throw new RadiusDecodeError('NAS-IP-Address is not 4 octets');
        break;
      case Attr.nasIpv6Address:
        if (attr.value.length !== 16) throw new RadiusDecodeError('NAS-IPv6-Address is not 16 octets');
        break;
      case Attr.chapPassword:
        if (attr.value.length !== 17) throw new RadiusDecodeError('CHAP-Password is not 17 octets');
        break;
      default:
        break;
    }
  }
  if (messageAuthenticators > 1) throw new RadiusDecodeError('more than one Message-Authenticator');
  if (packet.code === RadiusCode.accessRequest) {
    const count = (type: number) => packet.attributes.filter((a) => a.type === type).length;
    if (count(Attr.userPassword) > 1) throw new RadiusDecodeError('more than one User-Password');
    if (count(Attr.userName) > 1) throw new RadiusDecodeError('more than one User-Name');
    if (count(Attr.state) > 1) throw new RadiusDecodeError('more than one State');
    if (count(Attr.userPassword) > 0 && count(Attr.chapPassword) > 0) {
      throw new RadiusDecodeError('both User-Password and CHAP-Password');
    }
  }
}

/** The first attribute of a type, or null. */
export function attribute(packet: Pick<RadiusPacket, 'attributes'>, type: number): Buffer | null {
  return packet.attributes.find((a) => a.type === type)?.value ?? null;
}

/** A text attribute as UTF-8, or null. */
export function textAttribute(packet: Pick<RadiusPacket, 'attributes'>, type: number): string | null {
  const value = attribute(packet, type);
  return value === null ? null : value.toString('utf8');
}

/** Vendor ids of every Vendor-Specific attribute. */
export function vendorIds(packet: Pick<RadiusPacket, 'attributes'>): number[] {
  return packet.attributes
    .filter((a) => a.type === Attr.vendorSpecific && a.value.length >= 4)
    .map((a) => a.value.readUInt32BE(0));
}

const md5 = (...parts: Buffer[]) => {
  const hash = createHash('md5');
  for (const part of parts) hash.update(part);
  return hash.digest();
};

/** HMAC-MD5 over the packet with the Message-Authenticator value zeroed. */
function messageAuthenticatorOf(raw: Buffer, secret: Buffer, authenticator: Buffer): Buffer | null {
  const copy = Buffer.from(raw);
  authenticator.copy(copy, 4);
  let offset = MIN_PACKET;
  let found = false;
  while (offset < copy.length) {
    const type = copy[offset]!;
    const len = copy[offset + 1]!;
    if (type === Attr.messageAuthenticator) {
      copy.fill(0, offset + 2, offset + len);
      found = true;
    }
    offset += len;
  }
  if (!found) return null;
  return createHmac('md5', secret).update(copy).digest();
}

/**
 * Whether a request carries a Message-Authenticator that verifies with
 * `secret`. False when it carries none: one is required on every request.
 */
export function verifyRequestMessageAuthenticator(packet: RadiusPacket, secret: Buffer): boolean {
  const presented = attribute(packet, Attr.messageAuthenticator);
  if (!presented) return false;
  const expected = messageAuthenticatorOf(packet.raw, secret, packet.authenticator);
  return expected !== null && timingSafeEqual(expected, presented);
}

/**
 * Verifies a response's Message-Authenticator and Response Authenticator
 * against the request it answers. For clients, and for tests.
 */
export function verifyResponse(response: RadiusPacket, requestAuthenticator: Buffer, secret: Buffer): boolean {
  const presented = attribute(response, Attr.messageAuthenticator);
  if (!presented) return false;
  const expectedMa = messageAuthenticatorOf(response.raw, secret, requestAuthenticator);
  if (!expectedMa || !timingSafeEqual(expectedMa, presented)) return false;
  const expected = md5(response.raw.subarray(0, 4), requestAuthenticator, response.raw.subarray(MIN_PACKET), secret);
  return timingSafeEqual(expected, response.authenticator);
}

function encodeAttributes(attributes: RadiusAttribute[]): Buffer {
  const parts: Buffer[] = [];
  for (const attr of attributes) {
    if (attr.type < 1 || attr.type > 255) throw new RangeError(`attribute type ${attr.type}`);
    if (attr.value.length > MAX_ATTRIBUTE_VALUE) throw new RangeError(`attribute ${attr.type} value of ${attr.value.length} octets`);
    parts.push(Buffer.from([attr.type, attr.value.length + 2]), attr.value);
  }
  return Buffer.concat(parts);
}

function header(code: number, identifier: number, length: number, authenticator: Buffer): Buffer {
  const head = Buffer.alloc(MIN_PACKET);
  head[0] = code;
  head[1] = identifier;
  head.writeUInt16BE(length, 2);
  authenticator.copy(head, 4);
  return head;
}

/**
 * A response (Access-Accept, -Reject or -Challenge) to `request`, signed with
 * `secret`: Message-Authenticator first (the Blast-RADIUS mitigation), then
 * `attributes`, then the request's Proxy-State attributes in order; then the
 * Response Authenticator.
 */
export function encodeResponse(
  request: Pick<RadiusPacket, 'identifier' | 'authenticator' | 'attributes'>,
  code: number,
  attributes: RadiusAttribute[],
  secret: Buffer,
): Buffer {
  const proxyStates = request.attributes.filter((a) => a.type === Attr.proxyState);
  const body = encodeAttributes([
    { type: Attr.messageAuthenticator, value: Buffer.alloc(AUTH_LEN) },
    ...attributes.filter((a) => a.type !== Attr.messageAuthenticator && a.type !== Attr.proxyState),
    ...proxyStates,
  ]);
  const length = MIN_PACKET + body.length;
  if (length > MAX_PACKET) throw new RangeError(`response of ${length} octets exceeds 4096`);
  const packet = Buffer.concat([header(code, request.identifier, length, request.authenticator), body]);
  const ma = createHmac('md5', secret).update(packet).digest();
  ma.copy(packet, MIN_PACKET + 2);
  const responseAuthenticator = md5(packet.subarray(0, 4), request.authenticator, packet.subarray(MIN_PACKET), secret);
  responseAuthenticator.copy(packet, 4);
  return packet;
}

/**
 * An Access-Request or Status-Server with a random Request Authenticator and
 * a Message-Authenticator. For clients, and for tests.
 */
export function encodeRequest(
  code: number,
  identifier: number,
  attributes: RadiusAttribute[],
  secret: Buffer,
  options: { authenticator?: Buffer; messageAuthenticator?: boolean } = {},
): { packet: Buffer; authenticator: Buffer } {
  const authenticator = options.authenticator ?? randomBytes(AUTH_LEN);
  const withMa = options.messageAuthenticator ?? true;
  const body = encodeAttributes([
    ...(withMa ? [{ type: Attr.messageAuthenticator, value: Buffer.alloc(AUTH_LEN) }] : []),
    ...attributes,
  ]);
  const packet = Buffer.concat([header(code, identifier, MIN_PACKET + body.length, authenticator), body]);
  if (withMa) createHmac('md5', secret).update(packet).digest().copy(packet, MIN_PACKET + 2);
  return { packet, authenticator };
}

/**
 * Hides a password in a User-Password attribute (RFC 2865 section 5.2). For
 * clients, and for tests.
 */
export function encryptUserPassword(password: Buffer, secret: Buffer, requestAuthenticator: Buffer): Buffer {
  if (password.length > 128) throw new RangeError('password longer than 128 octets');
  const padded = Buffer.alloc(Math.max(16, Math.ceil(password.length / 16) * 16));
  password.copy(padded);
  const out = Buffer.alloc(padded.length);
  let previous = requestAuthenticator;
  for (let i = 0; i < padded.length; i += 16) {
    const b = md5(secret, previous);
    for (let j = 0; j < 16; j++) out[i + j] = padded[i + j]! ^ b[j]!;
    previous = out.subarray(i, i + 16);
  }
  return out;
}

/**
 * Recovers the password from a User-Password attribute. Trailing NUL padding
 * is removed; the result is the octets the user typed.
 */
export function decryptUserPassword(hidden: Buffer, secret: Buffer, requestAuthenticator: Buffer): Buffer {
  if (hidden.length < 16 || hidden.length > 128 || hidden.length % 16 !== 0) {
    throw new RadiusDecodeError(`User-Password of ${hidden.length} octets`);
  }
  const out = Buffer.alloc(hidden.length);
  let previous = requestAuthenticator;
  for (let i = 0; i < hidden.length; i += 16) {
    const b = md5(secret, previous);
    for (let j = 0; j < 16; j++) out[i + j] = hidden[i + j]! ^ b[j]!;
    previous = hidden.subarray(i, i + 16);
  }
  let end = out.length;
  while (end > 0 && out[end - 1] === 0) end -= 1;
  return out.subarray(0, end);
}

/** Text attribute helper for building responses. */
export function textValue(type: number, text: string): RadiusAttribute {
  return { type, value: Buffer.from(text, 'utf8') };
}

/** Dotted-quad text of a NAS-IP-Address value. */
export function ipv4Text(value: Buffer | null): string | null {
  if (!value || value.length !== 4) return null;
  return [...value].join('.');
}
