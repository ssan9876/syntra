import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cidrContains, parseCidr } from './cidr.js';
import {
  Attr,
  RadiusCode,
  RadiusDecodeError,
  decodePacket,
  decryptUserPassword,
  encodeRequest,
  encodeResponse,
  encryptUserPassword,
  verifyRequestMessageAuthenticator,
  verifyResponse,
} from './packet.js';

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');

// RFC 2865 section 7.1: user nemo, password arctangent, secret xyzzy5461.
const SECRET = Buffer.from('xyzzy5461');
const RFC_REQUEST = hex(
  '01 00 00 38 0f 40 3f 94 73 97 80 57 bd 83 d5 cb 98 f4 22 7a 01 06 6e 65 6d 6f 02 12 0d be 70 8d 93 d4 13 ce 31 96 e4 3f 78 2a 0a ee 04 06 c0 a8 01 10 05 06 00 00 00 03',
);
const RFC_ACCEPT = hex('02 00 00 26 86 fe 22 0e 76 24 ba 2a 10 05 f6 bf 9b 55 e0 b2 06 06 00 00 00 01 0f 06 00 00 00 00 0e 06 c0 a8 01 03');

describe('RADIUS packet codec', () => {
  it('decodes the RFC 2865 example request and recovers the password', () => {
    const packet = decodePacket(RFC_REQUEST);
    expect(packet.code).toBe(RadiusCode.accessRequest);
    expect(packet.attributes.map((a) => a.type)).toEqual([Attr.userName, Attr.userPassword, Attr.nasIpAddress, Attr.nasPort]);
    const hidden = packet.attributes.find((a) => a.type === Attr.userPassword)!.value;
    expect(decryptUserPassword(hidden, SECRET, packet.authenticator).toString()).toBe('arctangent');
    expect(encryptUserPassword(Buffer.from('arctangent'), SECRET, packet.authenticator)).toEqual(hidden);
  });

  it('computes the RFC 2865 example Response Authenticator', () => {
    const request = decodePacket(RFC_REQUEST);
    const expected = createHash('md5')
      .update(RFC_ACCEPT.subarray(0, 4))
      .update(request.authenticator)
      .update(RFC_ACCEPT.subarray(20))
      .update(SECRET)
      .digest();
    expect(expected).toEqual(RFC_ACCEPT.subarray(4, 20));
  });

  it('round-trips passwords of 1 to 128 octets', () => {
    const auth = Buffer.alloc(16, 7);
    for (const length of [1, 15, 16, 17, 64, 128]) {
      const password = Buffer.alloc(length, 0x61);
      const hidden = encryptUserPassword(password, SECRET, auth);
      expect(hidden.length % 16).toBe(0);
      expect(decryptUserPassword(hidden, SECRET, auth)).toEqual(password);
    }
  });

  it('accepts padding after the length field and ignores it', () => {
    const packet = decodePacket(Buffer.concat([RFC_REQUEST, Buffer.alloc(10)]));
    expect(packet.raw.length).toBe(0x38);
  });

  it.each([
    ['shorter than 20 octets', RFC_REQUEST.subarray(0, 19)],
    ['length field beyond the datagram', RFC_REQUEST.subarray(0, 0x37)],
    ['length field below 20', (() => { const b = Buffer.from(RFC_REQUEST); b.writeUInt16BE(19, 2); return b; })()],
    ['attribute length 0', (() => { const b = Buffer.from(RFC_REQUEST); b[21] = 0; return b; })()],
    ['attribute overrunning the packet', (() => { const b = Buffer.from(RFC_REQUEST); b[0x33] = 9; return b; })()],
    ['User-Password of 17 octets', (() => {
      const { packet } = encodeRequest(RadiusCode.accessRequest, 1, [{ type: Attr.userPassword, value: Buffer.alloc(17) }], SECRET);
      return packet;
    })()],
    ['two Message-Authenticators', (() => {
      const { packet } = encodeRequest(RadiusCode.accessRequest, 1, [{ type: Attr.messageAuthenticator, value: Buffer.alloc(16) }], SECRET);
      return packet;
    })()],
    ['a short Message-Authenticator', (() => {
      const { packet } = encodeRequest(RadiusCode.accessRequest, 1, [{ type: Attr.messageAuthenticator, value: Buffer.alloc(8) }], SECRET, {
        messageAuthenticator: false,
      });
      return packet;
    })()],
    ['User-Password with CHAP-Password', (() => {
      const { packet } = encodeRequest(
        RadiusCode.accessRequest,
        1,
        [
          { type: Attr.userPassword, value: Buffer.alloc(16) },
          { type: Attr.chapPassword, value: Buffer.alloc(17) },
        ],
        SECRET,
      );
      return packet;
    })()],
  ])('refuses a packet with %s', (_name, bytes) => {
    expect(() => decodePacket(bytes)).toThrow(RadiusDecodeError);
  });

  it('verifies a Message-Authenticator and refuses a tampered or missing one', () => {
    const { packet } = encodeRequest(RadiusCode.accessRequest, 9, [{ type: Attr.userName, value: Buffer.from('jane') }], SECRET);
    expect(verifyRequestMessageAuthenticator(decodePacket(packet), SECRET)).toBe(true);
    expect(verifyRequestMessageAuthenticator(decodePacket(packet), Buffer.from('other'))).toBe(false);
    const tampered = Buffer.from(packet);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    expect(verifyRequestMessageAuthenticator(decodePacket(tampered), SECRET)).toBe(false);
    const { packet: bare } = encodeRequest(RadiusCode.accessRequest, 9, [{ type: Attr.userName, value: Buffer.from('jane') }], SECRET, {
      messageAuthenticator: false,
    });
    expect(verifyRequestMessageAuthenticator(decodePacket(bare), SECRET)).toBe(false);
  });

  it('signs a response with the Message-Authenticator first and copies Proxy-State', () => {
    const { packet } = encodeRequest(
      RadiusCode.accessRequest,
      3,
      [
        { type: Attr.userName, value: Buffer.from('jane') },
        { type: Attr.proxyState, value: Buffer.from('p1') },
        { type: Attr.proxyState, value: Buffer.from('p2') },
      ],
      SECRET,
    );
    const request = decodePacket(packet);
    const raw = encodeResponse(request, RadiusCode.accessAccept, [{ type: Attr.class, value: Buffer.from('staff') }], SECRET);
    const response = decodePacket(raw);
    expect(response.identifier).toBe(3);
    expect(response.attributes.map((a) => a.type)).toEqual([Attr.messageAuthenticator, Attr.class, Attr.proxyState, Attr.proxyState]);
    expect(response.attributes[2]!.value.toString()).toBe('p1');
    expect(verifyResponse(response, request.authenticator, SECRET)).toBe(true);
    expect(verifyResponse(response, request.authenticator, Buffer.from('other'))).toBe(false);
    expect(verifyResponse(response, Buffer.alloc(16), SECRET)).toBe(false);
  });

  it('refuses to encode a response over 4096 octets or an attribute over 253', () => {
    const request = decodePacket(encodeRequest(RadiusCode.accessRequest, 1, [], SECRET).packet);
    expect(() => encodeResponse(request, RadiusCode.accessAccept, [{ type: Attr.class, value: Buffer.alloc(254) }], SECRET)).toThrow(RangeError);
    const many = Array.from({ length: 20 }, () => ({ type: Attr.class, value: Buffer.alloc(250) }));
    expect(() => encodeResponse(request, RadiusCode.accessAccept, many, SECRET)).toThrow(RangeError);
  });
});

describe('client address ranges', () => {
  it.each([
    ['192.0.2.10', '192.0.2.10/32'],
    ['192.0.2.0/24', '192.0.2.0/24'],
    ['10.0.0.0/8', '10.0.0.0/8'],
    ['2001:db8::/32', '2001:db8::/32'],
    ['2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8::1/128'],
    ['::ffff:192.0.2.1', '::ffff:c000:201/128'],
    ['0.0.0.0/0', '0.0.0.0/0'],
  ])('parses %s as %s', (input, text) => {
    expect(parseCidr(input)?.text).toBe(text);
  });

  it.each(['192.0.2.10/24', '192.0.2.0/33', '300.1.1.1', 'host.example', '2001:db8::1/129', '10.0.0.0/', ''])('refuses %s', (input) => {
    expect(parseCidr(input)).toBeNull();
  });

  it('matches addresses inside a range only', () => {
    const v4 = parseCidr('192.0.2.0/25')!;
    expect(cidrContains(v4, '192.0.2.1')).toBe(true);
    expect(cidrContains(v4, '::ffff:192.0.2.1')).toBe(true);
    expect(cidrContains(v4, '192.0.2.200')).toBe(false);
    expect(cidrContains(v4, '2001:db8::1')).toBe(false);
    const v6 = parseCidr('2001:db8::/48')!;
    expect(cidrContains(v6, '2001:db8:0:1::5')).toBe(true);
    expect(cidrContains(v6, '2001:db9::1')).toBe(false);
  });
});
