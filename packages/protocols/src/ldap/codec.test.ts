import { describe, expect, it } from 'vitest';
import {
  BerError,
  CONSTRUCTED,
  CONTEXT,
  TAG_SEQUENCE,
  constructed,
  decodeInteger,
  elementSize,
  encodeBoolean,
  encodeEnumerated,
  encodeInteger,
  encodeString,
  readChildren,
  readElement,
  tlv,
} from './ber.js';
import { DnError, depthBelow, escapeDnValue, normalizeDn, normalizeRdns, parseDn } from './dn.js';
import { matchesFilter, parseGeneralizedTime, prepareEntry, selectAttributes, type DirectoryEntry } from './entry.js';
import { MessageFramer } from './framer.js';
import {
  LdapProtocolError,
  OID_PAGED_RESULTS,
  Op,
  decodeMessage,
  decodePagedResults,
  encodeEntry,
  encodePagedResultsValue,
  encodeResult,
  type Filter,
} from './protocol.js';

// ------------------------------------------------------------------ helpers

const eq = (attr: string, value: string) =>
  constructed(CONTEXT | CONSTRUCTED | 3, [encodeString(attr), encodeString(value)]);
const present = (attr: string) => tlv(CONTEXT | 7, Buffer.from(attr));

function searchRequest(opts: { base?: string; scope?: number; filter?: Buffer; attributes?: string[]; sizeLimit?: number }) {
  return constructed(Op.searchRequest, [
    encodeString(opts.base ?? 'dc=acme,dc=syntra'),
    encodeEnumerated(opts.scope ?? 2),
    encodeEnumerated(0),
    encodeInteger(opts.sizeLimit ?? 0),
    encodeInteger(0),
    encodeBoolean(false),
    opts.filter ?? present('objectClass'),
    constructed(TAG_SEQUENCE, (opts.attributes ?? []).map((a) => encodeString(a))),
  ]);
}

function message(id: number, op: Buffer, controls?: Buffer): Buffer {
  return constructed(TAG_SEQUENCE, [encodeInteger(id), op, ...(controls ? [controls] : [])]);
}

function bind(name: string, password: string, version = 3) {
  return constructed(Op.bindRequest, [encodeInteger(version), encodeString(name), tlv(CONTEXT | 0, Buffer.from(password))]);
}

function filterOf(buf: Buffer): Filter {
  const decoded = decodeMessage(message(1, searchRequest({ filter: buf })));
  if (decoded.request.op !== 'search') throw new Error('not a search');
  return decoded.request.search.filter;
}

// --------------------------------------------------------------------- BER

describe('BER', () => {
  it('round-trips integers across the LDAP range', () => {
    for (const n of [0, 1, 127, 128, 255, 256, 65535, 2 ** 31 - 1, -1, -128, -129, -(2 ** 31)]) {
      expect(decodeInteger(readElement(encodeInteger(n)))).toBe(n);
    }
  });

  it('uses the shortest integer encoding', () => {
    expect(encodeInteger(127).toString('hex')).toBe('02017f');
    expect(encodeInteger(128).toString('hex')).toBe('02020080');
    expect(encodeInteger(-1).toString('hex')).toBe('0201ff');
  });

  it('refuses integers longer than four octets', () => {
    expect(() => decodeInteger(readElement(Buffer.from('020500ffffffff', 'hex')))).toThrow(BerError);
    expect(() => decodeInteger(readElement(Buffer.from('0200', 'hex')))).toThrow(BerError);
  });

  it('encodes long-form lengths', () => {
    const long = encodeString('x'.repeat(300));
    expect(long.subarray(0, 4).toString('hex')).toBe('0482012c');
    expect(readElement(long).content.length).toBe(300);
  });

  it('refuses the indefinite length form', () => {
    expect(() => readElement(Buffer.from('3080020101', 'hex'))).toThrow(/indefinite/);
  });

  it('refuses lengths of more than four octets', () => {
    expect(() => readElement(Buffer.from('3085010000000000', 'hex'))).toThrow(/length too long/);
  });

  it('refuses multi-octet tags', () => {
    expect(() => readElement(Buffer.from('1f2100', 'hex'))).toThrow(/multi-octet/);
  });

  it('refuses content shorter than its declared length', () => {
    expect(() => readElement(Buffer.from('300a0201', 'hex'))).toThrow(/truncated/);
  });

  it('refuses a child that runs past its parent', () => {
    // SEQUENCE of length 3 holding an INTEGER that claims 5 bytes.
    const el = readElement(Buffer.from('3003020501', 'hex'));
    expect(() => readChildren(el)).toThrow(BerError);
  });

  it('reports element size only once the whole element is present', () => {
    const whole = encodeString('hello');
    expect(elementSize(whole.subarray(0, 1), 1000)).toBeNull();
    expect(elementSize(whole.subarray(0, 3), 1000)).toBeNull();
    expect(elementSize(whole, 1000)).toBe(whole.length);
  });

  it('refuses an oversized element on its header alone', () => {
    expect(() => elementSize(Buffer.from('308410000000', 'hex'), 1024)).toThrow(/exceeds/);
  });
});

// ------------------------------------------------------------------ framer

describe('MessageFramer', () => {
  const one = message(1, bind('', ''));

  it('assembles a message split across chunks', () => {
    const framer = new MessageFramer(1024);
    expect(framer.push(one.subarray(0, 3))).toEqual([]);
    expect(framer.pending).toBe(true);
    expect(framer.push(one.subarray(3))).toEqual([one]);
    expect(framer.pending).toBe(false);
  });

  it('splits several messages in one chunk', () => {
    const two = message(2, bind('', ''));
    const framer = new MessageFramer(1024);
    expect(framer.push(Buffer.concat([one, two, two.subarray(0, 2)]))).toEqual([one, two]);
    expect(framer.pending).toBe(true);
  });

  it('refuses a stream that does not start with a SEQUENCE', () => {
    const framer = new MessageFramer(1024);
    expect(() => framer.push(Buffer.from('GET / HTTP/1.1\r\n'))).toThrow(BerError);
  });

  it('refuses a message larger than the cap before it arrives', () => {
    const framer = new MessageFramer(64);
    expect(() => framer.push(Buffer.from('30820100', 'hex'))).toThrow(/exceeds/);
  });

  it('refuses indefinite length framing', () => {
    expect(() => new MessageFramer(1024).push(Buffer.from('3080', 'hex'))).toThrow(/indefinite/);
  });
});

// --------------------------------------------------------------- messages

describe('decodeMessage', () => {
  it('decodes a simple bind', () => {
    const m = decodeMessage(message(7, bind('uid=jane,ou=people,dc=acme,dc=syntra', 's3cret')));
    expect(m.messageId).toBe(7);
    expect(m.request).toMatchObject({ op: 'bind', version: 3, name: 'uid=jane,ou=people,dc=acme,dc=syntra' });
    if (m.request.op !== 'bind' || m.request.auth.kind !== 'simple') throw new Error();
    expect(m.request.auth.password.toString()).toBe('s3cret');
  });

  it('decodes a SASL bind as such', () => {
    const sasl = constructed(Op.bindRequest, [
      encodeInteger(3),
      encodeString(''),
      constructed(CONTEXT | CONSTRUCTED | 3, [encodeString('EXTERNAL')]),
    ]);
    expect(decodeMessage(message(1, sasl)).request).toMatchObject({ op: 'bind', auth: { kind: 'sasl', mechanism: 'EXTERNAL' } });
  });

  it('decodes a search request', () => {
    const m = decodeMessage(message(2, searchRequest({ scope: 1, sizeLimit: 5, attributes: ['cn', 'mail'] })));
    expect(m.request).toEqual({
      op: 'search',
      search: {
        baseDn: 'dc=acme,dc=syntra',
        scope: 1,
        sizeLimit: 5,
        timeLimit: 0,
        typesOnly: false,
        filter: { type: 'present', attribute: 'objectClass' },
        attributes: ['cn', 'mail'],
      },
    });
  });

  it('decodes unbind and abandon', () => {
    expect(decodeMessage(message(3, tlv(Op.unbindRequest, Buffer.alloc(0)))).request).toEqual({ op: 'unbind' });
    expect(decodeMessage(message(4, tlv(Op.abandonRequest, Buffer.from([2])))).request).toEqual({ op: 'abandon', targetId: 2 });
  });

  it('decodes an extended request', () => {
    const ext = constructed(Op.extendedRequest, [tlv(CONTEXT | 0, Buffer.from('1.3.6.1.4.1.1466.20037'))]);
    expect(decodeMessage(message(5, ext)).request).toEqual({ op: 'extended', name: '1.3.6.1.4.1.1466.20037', value: null });
  });

  it('recognises every write operation so it can be refused', () => {
    const cases: [Buffer, string, number][] = [
      [constructed(Op.addRequest, [encodeString('cn=x'), constructed(TAG_SEQUENCE, [])]), 'add', Op.addResponse],
      [constructed(Op.modifyRequest, [encodeString('cn=x'), constructed(TAG_SEQUENCE, [])]), 'modify', Op.modifyResponse],
      [tlv(Op.delRequest, Buffer.from('cn=x')), 'delete', Op.delResponse],
      [constructed(Op.modifyDNRequest, [encodeString('cn=x'), encodeString('cn=y'), encodeBoolean(true)]), 'modifyDN', Op.modifyDNResponse],
      [constructed(Op.compareRequest, [encodeString('cn=x'), eq('cn', 'x')]), 'compare', Op.compareResponse],
    ];
    for (const [op, name, responseTag] of cases) {
      expect(decodeMessage(message(1, op)).request).toEqual({ op: 'refused', name, responseTag });
    }
  });

  it('decodes controls, criticality included', () => {
    const controls = constructed(CONTEXT | CONSTRUCTED | 0, [
      constructed(TAG_SEQUENCE, [
        encodeString(OID_PAGED_RESULTS),
        encodeBoolean(true),
        encodeString(encodePagedResultsValue(50, Buffer.from('abc'))),
      ]),
    ]);
    const m = decodeMessage(message(1, searchRequest({}), controls));
    expect(m.controls).toHaveLength(1);
    expect(m.controls[0]).toMatchObject({ type: OID_PAGED_RESULTS, critical: true });
    expect(decodePagedResults(m.controls[0]!.value)).toEqual({ size: 50, cookie: Buffer.from('abc') });
  });

  it('rejects an unknown operation with its message id', () => {
    try {
      decodeMessage(message(9, constructed(0x40 | 0x20 | 30, [])));
      throw new Error('did not throw');
    } catch (err) {
      expect(err).toBeInstanceOf(LdapProtocolError);
      expect((err as LdapProtocolError).messageId).toBe(9);
    }
  });

  it('rejects malformed messages', () => {
    const bad = [
      Buffer.from('3000', 'hex'), // empty LDAPMessage
      message(1, Buffer.alloc(0)), // id only
      constructed(TAG_SEQUENCE, [encodeString('x'), bind('', '')]), // id not an integer
      message(-1, bind('', '')), // negative id
      message(1, constructed(Op.bindRequest, [encodeInteger(3)])), // short bind
      message(1, constructed(Op.searchRequest, [encodeString('')])), // short search
      message(1, searchRequest({ scope: 7 })), // bad scope
      message(1, searchRequest({ sizeLimit: -1 })), // negative limit
      Buffer.concat([message(1, bind('', '')), Buffer.from([0])]), // trailing byte
    ];
    for (const buf of bad) expect(() => decodeMessage(buf), buf.toString('hex')).toThrow();
  });

  it('caps filter depth', () => {
    let f = present('cn');
    for (let i = 0; i < 40; i += 1) f = constructed(CONTEXT | CONSTRUCTED | 2, [f]);
    expect(() => filterOf(f)).toThrow(/too deep/);
  });

  it('caps filter size', () => {
    const wide = constructed(CONTEXT | CONSTRUCTED | 1, Array.from({ length: 300 }, () => present('cn')));
    expect(() => filterOf(wide)).toThrow(/too/);
  });

  it('caps the number of requested attributes', () => {
    expect(() =>
      decodeMessage(message(1, searchRequest({ attributes: Array.from({ length: 200 }, (_, i) => `a${i}`) }))),
    ).toThrow(/too many/);
  });
});

describe('filters', () => {
  it('decodes every supported filter type', () => {
    const substrings = constructed(CONTEXT | CONSTRUCTED | 4, [
      encodeString('cn'),
      constructed(TAG_SEQUENCE, [tlv(CONTEXT | 0, Buffer.from('ja')), tlv(CONTEXT | 1, Buffer.from('n')), tlv(CONTEXT | 2, Buffer.from('oe'))]),
    ]);
    const f = constructed(CONTEXT | CONSTRUCTED | 0, [
      eq('uid', 'jane'),
      constructed(CONTEXT | CONSTRUCTED | 1, [present('mail'), constructed(CONTEXT | CONSTRUCTED | 8, [encodeString('sn'), encodeString('Doe')])]),
      constructed(CONTEXT | CONSTRUCTED | 2, [substrings]),
    ]);
    expect(filterOf(f)).toEqual({
      type: 'and',
      filters: [
        { type: 'equality', attribute: 'uid', value: 'jane' },
        { type: 'or', filters: [{ type: 'present', attribute: 'mail' }, { type: 'approx', attribute: 'sn', value: 'Doe' }] },
        { type: 'not', filter: { type: 'substrings', attribute: 'cn', initial: 'ja', any: ['n'], final: 'oe' } },
      ],
    });
  });

  it('decodes greaterOrEqual and lessOrEqual, and extensibleMatch as unsupported', () => {
    expect(filterOf(constructed(CONTEXT | CONSTRUCTED | 5, [encodeString('x'), encodeString('1')]))).toEqual({ type: 'greaterOrEqual', attribute: 'x', value: '1' });
    expect(filterOf(constructed(CONTEXT | CONSTRUCTED | 6, [encodeString('x'), encodeString('1')]))).toEqual({ type: 'lessOrEqual', attribute: 'x', value: '1' });
    expect(filterOf(constructed(CONTEXT | CONSTRUCTED | 9, []))).toEqual({ type: 'unsupported', kind: 'extensibleMatch' });
  });

  it('refuses initial anywhere but first, and final anywhere but last', () => {
    const late = constructed(CONTEXT | CONSTRUCTED | 4, [
      encodeString('cn'),
      constructed(TAG_SEQUENCE, [tlv(CONTEXT | 1, Buffer.from('a')), tlv(CONTEXT | 0, Buffer.from('b'))]),
    ]);
    expect(() => filterOf(late)).toThrow(/first/);
  });

  const jane: DirectoryEntry = {
    dn: 'uid=jane,ou=people,dc=acme,dc=syntra',
    attributes: {
      objectClass: ['top', 'inetOrgPerson'],
      uid: ['jane'],
      cn: ['Jane  Doe'],
      sn: ['Doe'],
      mail: ['Jane.Doe@Acme.test'],
      memberOf: ['cn=Admins,ou=groups,dc=acme,dc=syntra'],
    },
    operational: { entryUUID: ['8c7b4f3e-0000-4000-8000-000000000001'] },
  };
  const p = prepareEntry(jane);
  const m = (f: Filter) => matchesFilter(f, p);

  it('matches equality case-insensitively, with spaces folded', () => {
    expect(m({ type: 'equality', attribute: 'MAIL', value: 'jane.doe@acme.test' })).toBe(true);
    expect(m({ type: 'equality', attribute: 'cn', value: 'jane doe' })).toBe(true);
    expect(m({ type: 'equality', attribute: 'uid', value: 'john' })).toBe(false);
  });

  it('treats approxMatch as equality', () => {
    expect(m({ type: 'approx', attribute: 'sn', value: 'doe' })).toBe(true);
    expect(m({ type: 'approx', attribute: 'sn', value: 'do' })).toBe(false);
  });

  it('compares DN-valued attributes as DNs', () => {
    expect(m({ type: 'equality', attribute: 'memberOf', value: 'CN=admins, OU=Groups, DC=acme, DC=syntra' })).toBe(true);
  });

  it('matches operational attributes in filters', () => {
    expect(m({ type: 'equality', attribute: 'entryUUID', value: '8C7B4F3E-0000-4000-8000-000000000001' })).toBe(true);
  });

  it('matches presence, objectClass always', () => {
    expect(m({ type: 'present', attribute: 'objectclass' })).toBe(true);
    expect(m({ type: 'present', attribute: 'mail' })).toBe(true);
    expect(m({ type: 'present', attribute: 'telephoneNumber' })).toBe(false);
  });

  it('matches substrings', () => {
    const s = (initial: string | null, any: string[], final: string | null) =>
      m({ type: 'substrings', attribute: 'mail', initial, any, final });
    expect(s('jane', [], null)).toBe(true);
    expect(s(null, [], '.test')).toBe(true);
    expect(s(null, ['doe', 'acme'], null)).toBe(true);
    expect(s(null, ['acme', 'doe'], null)).toBe(false);
    expect(s('jane', ['@'], 'test')).toBe(true);
    expect(s('john', [], null)).toBe(false);
  });

  it('combines with three-valued logic', () => {
    const undef: Filter = { type: 'unsupported', kind: 'extensibleMatch' };
    expect(m({ type: 'and', filters: [{ type: 'present', attribute: 'uid' }, undef] })).toBe(false);
    expect(m({ type: 'not', filter: undef })).toBe(false);
    expect(m({ type: 'or', filters: [undef, { type: 'present', attribute: 'uid' }] })).toBe(true);
    expect(m({ type: 'not', filter: { type: 'present', attribute: 'telephoneNumber' } })).toBe(true);
    expect(m({ type: 'and', filters: [] })).toBe(true);
    expect(m({ type: 'or', filters: [] })).toBe(false);
  });

  it('orders strings case-insensitively with >= and <=', () => {
    expect(m({ type: 'greaterOrEqual', attribute: 'sn', value: 'd' })).toBe(true);
    expect(m({ type: 'greaterOrEqual', attribute: 'sn', value: 'E' })).toBe(false);
    expect(m({ type: 'lessOrEqual', attribute: 'SN', value: 'DOE' })).toBe(true);
    expect(m({ type: 'lessOrEqual', attribute: 'sn', value: 'Do' })).toBe(false);
    expect(m({ type: 'greaterOrEqual', attribute: 'telephoneNumber', value: '1' })).toBe(false);
  });

  it('gives DN-valued attributes no ordering', () => {
    const ge: Filter = { type: 'greaterOrEqual', attribute: 'memberOf', value: 'cn=a' };
    expect(m(ge)).toBe(false);
    expect(m({ type: 'not', filter: ge })).toBe(false);
  });

  it('orders timestamps as generalized time', () => {
    const stamped = prepareEntry({ ...jane, operational: { ...jane.operational, modifyTimestamp: ['20261205103000Z'] } });
    const at = (type: 'greaterOrEqual' | 'lessOrEqual', value: string) =>
      matchesFilter({ type, attribute: 'modifyTimestamp', value }, stamped);
    expect(at('greaterOrEqual', '20261205103000Z')).toBe(true);
    expect(at('greaterOrEqual', '202612051031Z')).toBe(false);
    // 11:30+0100 is 10:30Z.
    expect(at('lessOrEqual', '20261205113000+0100')).toBe(true);
    expect(at('lessOrEqual', '20261205102959.9Z')).toBe(false);
    // Not a time: no answer, so not a match either way.
    expect(at('greaterOrEqual', 'yesterday')).toBe(false);
    expect(matchesFilter({ type: 'not', filter: { type: 'greaterOrEqual', attribute: 'modifyTimestamp', value: 'yesterday' } }, stamped)).toBe(false);
  });

  it('parses generalized time', () => {
    expect(parseGeneralizedTime('20261205103000Z')).toBe(Date.UTC(2026, 11, 5, 10, 30, 0));
    expect(parseGeneralizedTime('2026120510Z')).toBe(Date.UTC(2026, 11, 5, 10));
    expect(parseGeneralizedTime('20261205103000-0230')).toBe(Date.UTC(2026, 11, 5, 13, 0, 0));
    for (const bad of ['', '2026-12-05', '20261305103000Z', '20261205103000']) expect(parseGeneralizedTime(bad), bad).toBeNull();
  });

  it('selects attributes as requested', () => {
    const names = (requested: string[]) => selectAttributes(jane, requested, false).attributes.map((a) => a.type);
    expect(names([])).toEqual(['objectClass', 'uid', 'cn', 'sn', 'mail', 'memberOf']);
    expect(names(['*'])).not.toContain('entryUUID');
    expect(names(['+'])).toEqual(['entryUUID']);
    expect(names(['MAIL', 'entryuuid'])).toEqual(['mail', 'entryUUID']);
    expect(names(['1.1'])).toEqual([]);
    expect(selectAttributes(jane, ['uid'], true).attributes).toEqual([{ type: 'uid', values: [] }]);
  });
});

// --------------------------------------------------------------------- DN

describe('DN', () => {
  it('parses and normalises', () => {
    expect(normalizeDn('UID=Jane , OU=People,DC=Acme,dc=Syntra')).toBe('uid=jane,ou=people,dc=acme,dc=syntra');
    expect(parseDn('')).toEqual([]);
    expect(parseDn('cn=a+sn=b,dc=x')).toEqual([[{ type: 'cn', value: 'a' }, { type: 'sn', value: 'b' }], [{ type: 'dc', value: 'x' }]]);
  });

  it('handles escapes', () => {
    expect(parseDn('cn=Doe\\, Jane,dc=x')[0]).toEqual([{ type: 'cn', value: 'Doe, Jane' }]);
    expect(parseDn('cn=\\4a\\61ne,dc=x')[0]).toEqual([{ type: 'cn', value: 'Jane' }]);
    expect(parseDn('cn=#4a616e65,dc=x')[0]).toEqual([{ type: 'cn', value: 'Jane' }]);
    expect(parseDn('cn=\\ lead,dc=x')[0]).toEqual([{ type: 'cn', value: ' lead' }]);
    expect(escapeDnValue('Doe, Jane')).toBe('Doe\\, Jane');
    expect(escapeDnValue(' #x ')).toBe('\\ #x\\ ');
    expect(parseDn(`cn=${escapeDnValue('a+b=c<d>;"e\\')},dc=x`)[0]![0]!.value).toBe('a+b=c<d>;"e\\');
  });

  it('refuses malformed DNs', () => {
    for (const bad of ['cn', 'cn=a,', '=a', 'cn=a\\', 'cn=a\\zz', 'cn="a"', 'c n=a', 'cn=#abc', 'x'.repeat(5000)]) {
      expect(() => parseDn(bad), bad).toThrow(DnError);
    }
  });

  it('measures depth RDN by RDN, so an escaped comma cannot fake a suffix', () => {
    const base = normalizeRdns(parseDn('dc=acme,dc=syntra'));
    const at = (dn: string) => depthBelow(normalizeRdns(parseDn(dn)), base);
    expect(at('dc=acme,dc=syntra')).toBe(0);
    expect(at('ou=people,dc=acme,dc=syntra')).toBe(1);
    expect(at('uid=jane,ou=people,DC=Acme,dc=syntra')).toBe(2);
    expect(at('uid=a\\,dc=acme,dc=syntra')).toBe(-1);
    expect(at('dc=other,dc=syntra')).toBe(-1);
    expect(at('dc=syntra')).toBe(-1);
  });
});

// -------------------------------------------------------------- encoding

describe('responses', () => {
  it('encodes a result decodable as BER', () => {
    const buf = encodeResult(3, Op.bindResponse, { code: 49, message: 'Invalid credentials.' });
    const [id, op] = readChildren(readElement(buf));
    expect(decodeInteger(id!)).toBe(3);
    expect(op!.tag).toBe(Op.bindResponse);
    const [code, matched, diag] = readChildren(op!);
    expect(decodeInteger(code!)).toBe(49);
    expect(matched!.content.length).toBe(0);
    expect(diag!.content.toString()).toBe('Invalid credentials.');
  });

  it('encodes an entry with its attributes', () => {
    const buf = encodeEntry(2, { dn: 'uid=jane,dc=x', attributes: [{ type: 'cn', values: ['Jane', 'J'] }] });
    const [, op] = readChildren(readElement(buf));
    const [dn, attrs] = readChildren(op!);
    expect(dn!.content.toString()).toBe('uid=jane,dc=x');
    const [attr] = readChildren(attrs!);
    const [type, vals] = readChildren(attr!);
    expect(type!.content.toString()).toBe('cn');
    expect(readChildren(vals!).map((v) => v.content.toString())).toEqual(['Jane', 'J']);
  });
});
