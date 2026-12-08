import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { acceptNegotiate, GSS_C_DCE_STYLE, GSS_C_DELEG_FLAG, KEY_USAGE_AP_REP, parseGssChecksum, type AcceptOptions, type ServiceKey } from './acceptor.js';
import { decrypt, stringToKey } from './crypto.js';
import { parseApRep, parseEncApRepPart } from './messages.js';
import { MAX_TOKEN_BYTES, OID_KRB5, OID_NTLM, krb5ApReqToken, spnegoInitToken } from './spnego.js';
import { buildNegotiateCredential, gssChecksum, type TestTicketOptions } from './testing.js';
import { readElement } from './asn1.js';

const REALM = 'CORP.EXAMPLE.COM';
const SPN = 'HTTP/sso.corp.example.com';
const NOW = new Date('2026-12-06T12:00:00Z');
const KEY = stringToKey(18, 'service password', `${REALM}HTTPsso.corp.example.com`);
const KEY128 = stringToKey(17, 'service password', `${REALM}HTTPsso.corp.example.com`);

const serviceKey = (overrides: Partial<ServiceKey> = {}): ServiceKey => ({
  principal: SPN,
  realm: REALM,
  kvno: 3,
  etype: 18,
  key: KEY,
  ...overrides,
});

function memoryCache() {
  const seen = new Set<string>();
  return async ({ key }: { key: string }) => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

function options(overrides: Partial<AcceptOptions> = {}): AcceptOptions {
  return {
    realm: REALM,
    servicePrincipal: SPN,
    keys: [serviceKey()],
    now: NOW,
    remember: memoryCache(),
    ...overrides,
  };
}

function ticket(overrides: Partial<TestTicketOptions> = {}) {
  return buildNegotiateCredential({
    serviceKey: KEY,
    realm: REALM,
    servicePrincipal: SPN,
    client: 'jdoe',
    now: NOW,
    ...overrides,
  });
}

async function refusal(credential: string, opts = options()) {
  const result = await acceptNegotiate(credential, opts);
  if (result.ok) throw new Error('expected a refusal');
  return result.reason;
}

describe('acceptNegotiate', () => {
  it('accepts a SPNEGO-wrapped AES256 ticket and names the client', async () => {
    const result = await acceptNegotiate(ticket().credential, options());
    expect(result).toMatchObject({
      ok: true,
      client: { name: ['jdoe'], realm: REALM, nameType: 1 },
      mutual: true,
      channelBinding: 'none',
      etype: 18,
      kvno: 3,
    });
  });

  it('accepts AES128 and a bare Kerberos token', async () => {
    const { credential } = ticket({ serviceKey: KEY128, etype: 17, spnego: false });
    const result = await acceptNegotiate(credential, options({ keys: [serviceKey({ etype: 17, key: KEY128 })] }));
    expect(result.ok).toBe(true);
  });

  it('answers mutual authentication with an AP-REP the client can open', async () => {
    const { credential, sessionKey, ctime, cusec } = ticket();
    const result = await acceptNegotiate(credential, options());
    if (!result.ok || !result.responseToken) throw new Error('no response token');
    // NegTokenResp [1] { [0] accept-completed, [1] mech, [2] responseToken }
    const resp = readElement(result.responseToken, 0);
    expect(resp.tag).toBe(0xa1);
    const body = readElement(resp.content, 0);
    const negState = readElement(body.content, 0);
    expect(negState.content.equals(Buffer.from([0x0a, 0x01, 0x00]))).toBe(true);
    const mech = readElement(body.content, negState.end);
    const inner = readElement(readElement(body.content, mech.end).content, 0).content;
    // RFC 4121 token: [APPLICATION 0] { OID krb5, 02 00, AP-REP }
    const frame = readElement(inner, 0);
    const oid = readElement(frame.content, 0);
    expect(oid.content.equals(OID_KRB5)).toBe(true);
    expect(frame.content.subarray(oid.end, oid.end + 2)).toEqual(Buffer.from([2, 0]));
    const encPart = parseApRep(frame.content.subarray(oid.end + 2));
    const part = parseEncApRepPart(decrypt(sessionKey, KEY_USAGE_AP_REP, encPart.cipher));
    expect(part.ctime).toEqual(ctime);
    expect(part.cusec).toBe(cusec);
  });

  it('sends nothing back to a bare-Kerberos client that did not ask for mutual authentication', async () => {
    const { credential } = ticket({ mutual: false, spnego: false });
    const result = await acceptNegotiate(credential, options());
    expect(result).toMatchObject({ ok: true, mutual: false, responseToken: null });
  });

  it('refuses a replayed authenticator', async () => {
    const { credential } = ticket();
    const opts = options();
    expect((await acceptNegotiate(credential, opts)).ok).toBe(true);
    expect(await refusal(credential, opts)).toBe('replay');
  });

  it('does not record an authenticator that failed a check', async () => {
    const remembered: string[] = [];
    const opts = options({
      remember: async ({ key }) => {
        remembered.push(key);
        return true;
      },
    });
    await acceptNegotiate(ticket({ authenticatorClient: 'mallory' }).credential, opts);
    expect(remembered).toEqual([]);
  });

  it('refuses NTLM, raw and inside SPNEGO', async () => {
    const raw = Buffer.concat([Buffer.from('NTLMSSP\0', 'ascii'), Buffer.from([1, 0, 0, 0])]);
    expect(await refusal(raw.toString('base64'))).toBe('ntlm');
    const offer = spnegoInitToken(krb5ApReqToken(Buffer.alloc(4)), [OID_NTLM, OID_KRB5]);
    expect(await refusal(offer.toString('base64'))).toBe('ntlm');
  });

  it('refuses garbage, bad base64 and oversized tokens without throwing', async () => {
    expect(await refusal('not base64!')).toBe('malformed');
    expect(await refusal(Buffer.from('hello').toString('base64'))).toBe('malformed');
    expect(await refusal(randomBytes(300).toString('base64'))).toBe('malformed');
    expect(await refusal('A'.repeat(Math.ceil((MAX_TOKEN_BYTES * 4) / 3) + 100))).toBe('too_large');
    // A truncated real token.
    const { credential } = ticket();
    const bytes = Buffer.from(credential, 'base64');
    for (const cut of [10, 50, bytes.length - 1]) {
      expect(await refusal(bytes.subarray(0, cut).toString('base64'))).toBe('malformed');
    }
  });

  it('refuses RC4 and DES by name', async () => {
    const result = await acceptNegotiate(ticket({ wireEtype: 23 }).credential, options());
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_enctype' });
    expect(result.ok === false && result.message).toMatch(/rc4-hmac/);
    expect(await refusal(ticket({ wireEtype: 3 }).credential)).toBe('unsupported_enctype');
  });

  it('refuses a session key that is not AES', async () => {
    expect(await refusal(ticket({ sessionEtype: 23 }).credential)).toBe('unsupported_enctype');
  });

  it('refuses a ticket for another realm or another service', async () => {
    expect(await refusal(ticket({ realm: 'OTHER.EXAMPLE.COM' }).credential)).toBe('wrong_realm');
    expect(await refusal(ticket({ servicePrincipal: 'HTTP/other.corp.example.com' }).credential)).toBe('wrong_service');
    expect(await refusal(ticket({ servicePrincipal: 'host/sso.corp.example.com' }).credential)).toBe('wrong_service');
  });

  it('matches the service name without regard to case', async () => {
    expect((await acceptNegotiate(ticket({ servicePrincipal: 'http/SSO.corp.example.com' }).credential, options())).ok).toBe(true);
  });

  it('refuses a client from a trusted realm', async () => {
    expect(await refusal(ticket({ clientRealm: 'CHILD.CORP.EXAMPLE.COM' }).credential)).toBe('wrong_realm');
  });

  it('picks the key by version, and refuses an unknown version', async () => {
    const old = serviceKey({ kvno: 2, key: randomBytes(32) });
    expect((await acceptNegotiate(ticket().credential, options({ keys: [old, serviceKey()] }))).ok).toBe(true);
    expect(await refusal(ticket({ kvno: 4 }).credential)).toBe('no_key');
    expect(await refusal(ticket().credential, options({ keys: [serviceKey({ principal: 'HTTP/other' })] }))).toBe('no_key');
  });

  it('refuses a ticket sealed with a different key', async () => {
    expect(await refusal(ticket({ serviceKey: randomBytes(32) }).credential)).toBe('decrypt_failed');
  });

  it('refuses expired, future and invalid tickets', async () => {
    const hour = 3600_000;
    expect(await refusal(ticket({ endtime: new Date(NOW.getTime() - hour) }).credential)).toBe('ticket_expired');
    expect(await refusal(ticket({ authtime: new Date(NOW.getTime() + hour) }).credential)).toBe('ticket_not_yet_valid');
    expect(await refusal(ticket({ flagBits: [1, 7] }).credential)).toBe('ticket_invalid');
  });

  it('allows a few minutes of clock skew on the ticket, and no more', async () => {
    const ok = ticket({ endtime: new Date(NOW.getTime() - 4 * 60_000), ctime: new Date(NOW.getTime() - 4 * 60_000) });
    expect((await acceptNegotiate(ok.credential, options())).ok).toBe(true);
  });

  it('refuses an authenticator from outside the skew window', async () => {
    expect(await refusal(ticket({ ctime: new Date(NOW.getTime() - 6 * 60_000) }).credential)).toBe('clock_skew');
    expect(await refusal(ticket({ ctime: new Date(NOW.getTime() + 6 * 60_000) }).credential)).toBe('clock_skew');
  });

  it('refuses an authenticator naming another client', async () => {
    expect(await refusal(ticket({ authenticatorClient: 'administrator' }).credential)).toBe('client_mismatch');
  });

  it('refuses an addressed ticket', async () => {
    // HostAddresses: one IPv4 address.
    const addresses = Buffer.from('300f300da003020102a10604047f000001', 'hex');
    expect(await refusal(ticket({ addresses: Buffer.from(addresses) }).credential)).toBe('addressed_ticket');
  });

  it('ignores authorization data, and says so', async () => {
    // AuthorizationData: one AD-IF-RELEVANT element with opaque content.
    const ad = Buffer.from('300d300ba003020101a104040201ff', 'hex');
    const result = await acceptNegotiate(ticket({ authorizationData: ad }).credential, options());
    expect(result).toMatchObject({ ok: true, authorizationDataIgnored: true });
  });

  it('requires the RFC 4121 checksum', async () => {
    expect(await refusal(ticket({ checksum: null }).credential)).toBe('checksum_missing');
    expect(await refusal(ticket({ checksum: { cksumtype: 16, checksum: Buffer.alloc(12) } }).credential)).toBe('checksum_invalid');
    const short = { cksumtype: 0x8003, checksum: Buffer.alloc(20) };
    expect(await refusal(ticket({ checksum: short }).credential)).toBe('checksum_invalid');
  });

  it('refuses DCE-style contexts', async () => {
    expect(await refusal(ticket({ gssFlags: GSS_C_DCE_STYLE }).credential)).toBe('dce_style');
  });

  it('reports client channel bindings it cannot check, and enforces ones it can', async () => {
    const bindings = randomBytes(16);
    const unverified = await acceptNegotiate(ticket({ bindings }).credential, options());
    expect(unverified).toMatchObject({ ok: true, channelBinding: 'unverified' });
    const verified = await acceptNegotiate(ticket({ bindings }).credential, options({ channelBindings: bindings }));
    expect(verified).toMatchObject({ ok: true, channelBinding: 'verified' });
    expect(await refusal(ticket({ bindings }).credential, options({ channelBindings: randomBytes(16) }))).toBe('channel_binding_mismatch');
    expect(await refusal(ticket().credential, options({ channelBindings: bindings }))).toBe('channel_binding_mismatch');
  });

  it('refuses user-to-user tickets', async () => {
    // Re-encode with the use-session-key option: easiest by flipping the bit
    // in a freshly built token's ap-options (the first BIT STRING).
    const bytes = Buffer.from(ticket().credential, 'base64');
    const at = bytes.indexOf(Buffer.from([0x03, 0x05, 0x00]));
    bytes[at + 3]! |= 0x40;
    expect(await refusal(bytes.toString('base64'))).toBe('user_to_user');
  });
});

describe('parseGssChecksum', () => {
  it('skips a delegated credential and extensions, within bounds', () => {
    const base = gssChecksum(GSS_C_DELEG_FLAG).checksum;
    const deleg = Buffer.from([1, 0, 3, 0, 0xaa, 0xbb, 0xcc]);
    const ext = Buffer.from([0, 0, 0, 9, 0, 0, 0, 2, 1, 2]);
    expect(parseGssChecksum(Buffer.concat([base, deleg, ext])).flags).toBe(GSS_C_DELEG_FLAG);
    expect(() => parseGssChecksum(Buffer.concat([base, deleg.subarray(0, 5)]))).toThrow();
    expect(() => parseGssChecksum(Buffer.concat([base, Buffer.from([2, 0, 0, 0])]))).toThrow();
    expect(() => parseGssChecksum(Buffer.concat([gssChecksum(0).checksum, Buffer.from([0, 0, 0, 1, 0, 0, 1, 0])]))).toThrow();
  });
});
