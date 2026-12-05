/**
 * LDAPv3 messages (RFC 4511): decoding the requests this read-only directory
 * answers, and encoding its responses.
 *
 * Only Bind (simple), Search, Unbind, Abandon and the StartTLS extended
 * operation are understood. Every other request is still recognised by its
 * tag, so it can be refused with a proper response rather than by dropping
 * the connection.
 */
import {
  APPLICATION,
  BerError,
  CONSTRUCTED,
  CONTEXT,
  TAG_BOOLEAN,
  TAG_ENUMERATED,
  TAG_INTEGER,
  TAG_OCTET_STRING,
  TAG_SEQUENCE,
  TAG_SET,
  constructed,
  decodeBoolean,
  decodeInteger,
  decodeString,
  encodeBoolean,
  encodeEnumerated,
  encodeInteger,
  encodeString,
  expectTag,
  readChildren,
  readElement,
  tlv,
  type BerElement,
} from './ber.js';

export const ResultCode = {
  success: 0,
  operationsError: 1,
  protocolError: 2,
  timeLimitExceeded: 3,
  sizeLimitExceeded: 4,
  authMethodNotSupported: 7,
  unavailableCriticalExtension: 12,
  confidentialityRequired: 13,
  noSuchObject: 32,
  invalidDNSyntax: 34,
  inappropriateAuthentication: 48,
  invalidCredentials: 49,
  insufficientAccessRights: 50,
  busy: 51,
  unavailable: 52,
  unwillingToPerform: 53,
  other: 80,
} as const;
export type ResultCodeValue = (typeof ResultCode)[keyof typeof ResultCode];

export const OID_START_TLS = '1.3.6.1.4.1.1466.20037';
export const OID_NOTICE_OF_DISCONNECTION = '1.3.6.1.4.1.1466.20036';
export const OID_PAGED_RESULTS = '1.2.840.113556.1.4.319';
/** "Who am I?" (RFC 4532): the authorization identity of the connection. */
export const OID_WHO_AM_I = '1.3.6.1.4.1.4203.1.11.3';

/** Protocol operation tags (RFC 4511 section 4.2 onwards). */
export const Op = {
  bindRequest: APPLICATION | CONSTRUCTED | 0,
  bindResponse: APPLICATION | CONSTRUCTED | 1,
  unbindRequest: APPLICATION | 2,
  searchRequest: APPLICATION | CONSTRUCTED | 3,
  searchResultEntry: APPLICATION | CONSTRUCTED | 4,
  searchResultDone: APPLICATION | CONSTRUCTED | 5,
  modifyRequest: APPLICATION | CONSTRUCTED | 6,
  modifyResponse: APPLICATION | CONSTRUCTED | 7,
  addRequest: APPLICATION | CONSTRUCTED | 8,
  addResponse: APPLICATION | CONSTRUCTED | 9,
  delRequest: APPLICATION | 10,
  delResponse: APPLICATION | CONSTRUCTED | 11,
  modifyDNRequest: APPLICATION | CONSTRUCTED | 12,
  modifyDNResponse: APPLICATION | CONSTRUCTED | 13,
  compareRequest: APPLICATION | CONSTRUCTED | 14,
  compareResponse: APPLICATION | CONSTRUCTED | 15,
  abandonRequest: APPLICATION | 16,
  extendedRequest: APPLICATION | CONSTRUCTED | 23,
  extendedResponse: APPLICATION | CONSTRUCTED | 24,
} as const;

/** Requests refused with unwillingToPerform, and the response tag for each. */
const REFUSED: ReadonlyMap<number, { name: string; response: number }> = new Map([
  [Op.modifyRequest, { name: 'modify', response: Op.modifyResponse }],
  [Op.addRequest, { name: 'add', response: Op.addResponse }],
  [Op.delRequest, { name: 'delete', response: Op.delResponse }],
  [Op.modifyDNRequest, { name: 'modifyDN', response: Op.modifyDNResponse }],
  [Op.compareRequest, { name: 'compare', response: Op.compareResponse }],
]);

export interface Control {
  type: string;
  critical: boolean;
  value: Buffer | null;
}

export type Filter =
  | { type: 'and'; filters: Filter[] }
  | { type: 'or'; filters: Filter[] }
  | { type: 'not'; filter: Filter }
  | { type: 'equality'; attribute: string; value: string }
  | { type: 'approx'; attribute: string; value: string }
  | { type: 'present'; attribute: string }
  | {
      type: 'substrings';
      attribute: string;
      initial: string | null;
      any: string[];
      final: string | null;
    }
  | { type: 'greaterOrEqual'; attribute: string; value: string }
  | { type: 'lessOrEqual'; attribute: string; value: string }
  /** extensibleMatch: evaluates to Undefined, so it matches nothing. */
  | { type: 'unsupported'; kind: string };

export const Scope = { base: 0, one: 1, sub: 2 } as const;
export type ScopeValue = (typeof Scope)[keyof typeof Scope];

export interface SearchRequest {
  baseDn: string;
  scope: ScopeValue;
  sizeLimit: number;
  timeLimit: number;
  typesOnly: boolean;
  filter: Filter;
  /** As requested, case preserved. Empty means all user attributes. */
  attributes: string[];
}

export type Request =
  | { op: 'bind'; version: number; name: string; auth: { kind: 'simple'; password: Buffer } | { kind: 'sasl'; mechanism: string } }
  | { op: 'unbind' }
  | { op: 'search'; search: SearchRequest }
  | { op: 'abandon'; targetId: number }
  | { op: 'extended'; name: string; value: Buffer | null }
  | { op: 'refused'; name: string; responseTag: number };

export interface LdapMessage {
  messageId: number;
  request: Request;
  controls: Control[];
}

/** Limits on what one filter may contain. A filter is attacker-supplied. */
const MAX_FILTER_DEPTH = 16;
const MAX_FILTER_NODES = 256;
const MAX_ATTRIBUTES = 128;
const MAX_CONTROLS = 16;
const MAX_INT = 2 ** 31 - 1;

/**
 * Thrown for a message that is well-framed BER but not a valid LDAP request.
 * Carries the message id when it was readable, so the server can answer
 * protocolError on it before disconnecting.
 */
export class LdapProtocolError extends Error {
  override readonly name = 'LdapProtocolError';
  constructor(
    message: string,
    readonly messageId: number | null,
  ) {
    super(message);
  }
}

function decodeFilter(el: BerElement, budget: { nodes: number }, depth: number): Filter {
  if (depth > MAX_FILTER_DEPTH) throw new BerError('filter too deep');
  budget.nodes += 1;
  if (budget.nodes > MAX_FILTER_NODES) throw new BerError('filter too large');

  const ava = (): { attribute: string; value: string } => {
    const [desc, value] = readChildren(el, 2);
    return {
      attribute: decodeString(expectTag(desc, TAG_OCTET_STRING, 'attribute')),
      value: decodeString(expectTag(value, TAG_OCTET_STRING, 'assertion value')),
    };
  };

  switch (el.tag) {
    case CONTEXT | CONSTRUCTED | 0:
    case CONTEXT | CONSTRUCTED | 1: {
      const children = readChildren(el, MAX_FILTER_NODES);
      const filters = children.map((c) => decodeFilter(c, budget, depth + 1));
      return { type: el.tag === (CONTEXT | CONSTRUCTED | 0) ? 'and' : 'or', filters };
    }
    case CONTEXT | CONSTRUCTED | 2: {
      const children = readChildren(el, 2);
      if (children.length !== 1) throw new BerError('not takes one filter');
      return { type: 'not', filter: decodeFilter(children[0]!, budget, depth + 1) };
    }
    case CONTEXT | CONSTRUCTED | 3:
      return { type: 'equality', ...ava() };
    case CONTEXT | CONSTRUCTED | 8:
      return { type: 'approx', ...ava() };
    case CONTEXT | 7:
      return { type: 'present', attribute: decodeString(el) };
    case CONTEXT | CONSTRUCTED | 4: {
      const [desc, seq] = readChildren(el, 2);
      const attribute = decodeString(expectTag(desc, TAG_OCTET_STRING, 'attribute'));
      const parts = readChildren(expectTag(seq, TAG_SEQUENCE, 'substrings'), 64);
      if (parts.length === 0) throw new BerError('empty substrings');
      let initial: string | null = null;
      let final: string | null = null;
      const any: string[] = [];
      parts.forEach((part, index) => {
        const value = decodeString(part);
        if (part.tag === (CONTEXT | 0)) {
          if (index !== 0) throw new BerError('initial must come first');
          initial = value;
        } else if (part.tag === (CONTEXT | 1)) {
          any.push(value);
        } else if (part.tag === (CONTEXT | 2)) {
          if (index !== parts.length - 1) throw new BerError('final must come last');
          final = value;
        } else {
          throw new BerError('bad substring choice');
        }
      });
      return { type: 'substrings', attribute, initial, any, final };
    }
    case CONTEXT | CONSTRUCTED | 5:
      return { type: 'greaterOrEqual', ...ava() };
    case CONTEXT | CONSTRUCTED | 6:
      return { type: 'lessOrEqual', ...ava() };
    case CONTEXT | CONSTRUCTED | 9:
      return { type: 'unsupported', kind: 'extensibleMatch' };
    default:
      throw new BerError(`unknown filter tag 0x${el.tag.toString(16)}`);
  }
}

function decodeControls(el: BerElement): Control[] {
  return readChildren(el, MAX_CONTROLS).map((c) => {
    const parts = readChildren(expectTag(c, TAG_SEQUENCE, 'control'), 3);
    const type = decodeString(expectTag(parts[0], TAG_OCTET_STRING, 'control type'));
    let critical = false;
    let value: Buffer | null = null;
    for (const part of parts.slice(1)) {
      if (part.tag === TAG_BOOLEAN) critical = decodeBoolean(part);
      else if (part.tag === TAG_OCTET_STRING) value = Buffer.from(part.content);
      else throw new BerError('bad control');
    }
    return { type, critical, value };
  });
}

function nonNegative(n: number, what: string): number {
  if (n < 0 || n > MAX_INT) throw new BerError(`${what} out of range`);
  return n;
}

function decodeSearch(el: BerElement): SearchRequest {
  const parts = readChildren(el, 8);
  if (parts.length !== 8) throw new BerError('search request has the wrong number of fields');
  const scope = decodeInteger(expectTag(parts[1], TAG_ENUMERATED, 'scope'));
  if (scope !== 0 && scope !== 1 && scope !== 2) throw new BerError('bad scope');
  const deref = decodeInteger(expectTag(parts[2], TAG_ENUMERATED, 'derefAliases'));
  if (deref < 0 || deref > 3) throw new BerError('bad derefAliases');
  const attributes = readChildren(expectTag(parts[7], TAG_SEQUENCE, 'attributes'), MAX_ATTRIBUTES).map(
    (a) => decodeString(expectTag(a, TAG_OCTET_STRING, 'attribute')),
  );
  return {
    baseDn: decodeString(expectTag(parts[0], TAG_OCTET_STRING, 'baseObject')),
    scope,
    sizeLimit: nonNegative(decodeInteger(expectTag(parts[3], TAG_INTEGER, 'sizeLimit')), 'sizeLimit'),
    timeLimit: nonNegative(decodeInteger(expectTag(parts[4], TAG_INTEGER, 'timeLimit')), 'timeLimit'),
    typesOnly: decodeBoolean(expectTag(parts[5], TAG_BOOLEAN, 'typesOnly')),
    filter: decodeFilter(parts[6]!, { nodes: 0 }, 0),
    attributes,
  };
}

function decodeBind(el: BerElement): Request {
  const parts = readChildren(el, 3);
  if (parts.length !== 3) throw new BerError('bind request has the wrong number of fields');
  const version = decodeInteger(expectTag(parts[0], TAG_INTEGER, 'version'));
  const name = decodeString(expectTag(parts[1], TAG_OCTET_STRING, 'name'));
  const auth = parts[2]!;
  if (auth.tag === (CONTEXT | 0)) {
    return { op: 'bind', version, name, auth: { kind: 'simple', password: Buffer.from(auth.content) } };
  }
  if (auth.tag === (CONTEXT | CONSTRUCTED | 3)) {
    const [mech] = readChildren(auth, 2);
    return {
      op: 'bind',
      version,
      name,
      auth: { kind: 'sasl', mechanism: decodeString(expectTag(mech, TAG_OCTET_STRING, 'mechanism')) },
    };
  }
  throw new BerError('unknown authentication choice');
}

/**
 * Decodes one complete LDAPMessage. `buf` must be exactly one message, as the
 * framer hands it over.
 *
 * Throws BerError when the bytes are not BER the decoder can trust (the
 * connection should close), and LdapProtocolError when they are BER but not a
 * request this server understands.
 */
export function decodeMessage(buf: Buffer): LdapMessage {
  const outer = readElement(buf, 0);
  if (outer.end !== buf.length) throw new BerError('trailing bytes after message');
  const parts = readChildren(expectTag(outer, TAG_SEQUENCE, 'LDAPMessage'), 3);
  const messageId = decodeInteger(expectTag(parts[0], TAG_INTEGER, 'messageID'));
  if (messageId < 0) throw new BerError('negative messageID');
  const opEl = parts[1];
  if (!opEl) throw new BerError('missing protocolOp');

  let controls: Control[] = [];
  if (parts[2]) controls = decodeControls(expectTag(parts[2], CONTEXT | CONSTRUCTED | 0, 'controls'));

  const refused = REFUSED.get(opEl.tag);
  if (refused) return { messageId, controls, request: { op: 'refused', name: refused.name, responseTag: refused.response } };

  switch (opEl.tag) {
    case Op.bindRequest:
      return { messageId, controls, request: decodeBind(opEl) };
    case Op.unbindRequest:
      return { messageId, controls, request: { op: 'unbind' } };
    case Op.searchRequest:
      return { messageId, controls, request: { op: 'search', search: decodeSearch(opEl) } };
    case Op.abandonRequest:
      return { messageId, controls, request: { op: 'abandon', targetId: decodeInteger(opEl) } };
    case Op.extendedRequest: {
      const ext = readChildren(opEl, 2);
      const name = decodeString(expectTag(ext[0], CONTEXT | 0, 'requestName'));
      const value = ext[1] ? Buffer.from(expectTag(ext[1], CONTEXT | 1, 'requestValue').content) : null;
      return { messageId, controls, request: { op: 'extended', name, value } };
    }
    default:
      throw new LdapProtocolError(`unknown operation 0x${opEl.tag.toString(16)}`, messageId);
  }
}

/** The paged results control's value: `SEQUENCE { size INTEGER, cookie OCTET STRING }`. */
export function decodePagedResults(value: Buffer | null): { size: number; cookie: Buffer } {
  if (!value) throw new BerError('paged results control has no value');
  const el = readElement(value, 0);
  const [size, cookie] = readChildren(expectTag(el, TAG_SEQUENCE, 'paged results'), 2);
  return {
    size: nonNegative(decodeInteger(expectTag(size, TAG_INTEGER, 'page size')), 'page size'),
    cookie: Buffer.from(expectTag(cookie, TAG_OCTET_STRING, 'cookie').content),
  };
}

// ---------------------------------------------------------------- encoding

function message(messageId: number, op: Buffer, controls: Control[] = []): Buffer {
  const parts = [encodeInteger(messageId), op];
  if (controls.length > 0) {
    parts.push(
      constructed(
        CONTEXT | CONSTRUCTED | 0,
        controls.map((c) =>
          constructed(TAG_SEQUENCE, [
            encodeString(c.type),
            ...(c.critical ? [encodeBoolean(true)] : []),
            ...(c.value ? [encodeString(c.value)] : []),
          ]),
        ),
      ),
    );
  }
  return constructed(TAG_SEQUENCE, parts);
}

function result(code: number, matchedDn: string, diagnostic: string): Buffer[] {
  return [encodeEnumerated(code), encodeString(matchedDn), encodeString(diagnostic)];
}

export interface ResultInput {
  code: number;
  matchedDn?: string;
  message?: string;
}

/** Any LDAPResult-shaped response: bind, search done, or a refused operation's. */
export function encodeResult(messageId: number, tag: number, r: ResultInput, controls: Control[] = []): Buffer {
  return message(messageId, constructed(tag, result(r.code, r.matchedDn ?? '', r.message ?? '')), controls);
}

export function encodeExtendedResponse(
  messageId: number,
  r: ResultInput,
  responseName: string | null,
  responseValue: string | null = null,
): Buffer {
  const parts = result(r.code, r.matchedDn ?? '', r.message ?? '');
  if (responseName) parts.push(encodeString(responseName, CONTEXT | 10));
  if (responseValue !== null) parts.push(encodeString(responseValue, CONTEXT | 11));
  return message(messageId, constructed(Op.extendedResponse, parts));
}

/** Unsolicited notice that the server is closing the connection (RFC 4511 4.4.1). */
export function encodeNoticeOfDisconnection(code: number, text: string): Buffer {
  return encodeExtendedResponse(0, { code, message: text }, OID_NOTICE_OF_DISCONNECTION);
}

export interface EntryOut {
  dn: string;
  attributes: { type: string; values: string[] }[];
}

export function encodeEntry(messageId: number, entry: EntryOut): Buffer {
  return message(
    messageId,
    constructed(Op.searchResultEntry, [
      encodeString(entry.dn),
      constructed(
        TAG_SEQUENCE,
        entry.attributes.map((a) =>
          constructed(TAG_SEQUENCE, [encodeString(a.type), constructed(TAG_SET, a.values.map((v) => encodeString(v)))]),
        ),
      ),
    ]),
  );
}

export function encodePagedResultsValue(size: number, cookie: Buffer): Buffer {
  return constructed(TAG_SEQUENCE, [encodeInteger(size), encodeString(cookie)]);
}

// Re-exported for tests that build raw requests by hand.
export { tlv };
