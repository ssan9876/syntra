import { describe, expect, it } from 'vitest';
import {
  ProxyConfigError,
  hashProxySecret,
  newProxySecret,
  normalizeProxyExternalUrl,
  proxyCookieName,
  proxySecretMatches,
  validateProxyHeaders,
  PROXY_HEADER_DEFAULTS,
} from './proxy-config-service.js';
import { proxyTokenKey, signProxyToken, verifyProxyToken } from './proxy-token.js';

const key = proxyTokenKey('s'.repeat(32));
const base = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  applicationId: '22222222-2222-4222-8222-222222222222',
  sessionId: '33333333-3333-4333-8333-333333333333',
  userId: '44444444-4444-4444-8444-444444444444',
};
const expected = { tenantId: base.tenantId, applicationId: base.applicationId };
const NOW = Date.UTC(2026, 11, 7, 12);
const later = new Date(NOW + 60_000);

describe('proxy tokens', () => {
  it('round-trips a session and a code', () => {
    const session = signProxyToken(key, { ...base, purpose: 'session', expiresAt: later });
    expect(verifyProxyToken(key, session, { ...expected, purpose: 'session' }, NOW)).toMatchObject({
      sessionId: base.sessionId,
      userId: base.userId,
      expiresAt: later,
    });

    const code = signProxyToken(key, { ...base, purpose: 'code', expiresAt: later, state: 'a'.repeat(64), returnTo: '/x?y=1' });
    expect(verifyProxyToken(key, code, { ...expected, purpose: 'code' }, NOW)).toMatchObject({
      state: 'a'.repeat(64),
      returnTo: '/x?y=1',
    });
  });

  it('a code is not a session, and a session is not a code', () => {
    const session = signProxyToken(key, { ...base, purpose: 'session', expiresAt: later });
    const code = signProxyToken(key, { ...base, purpose: 'code', expiresAt: later, state: 'a'.repeat(64), returnTo: '/' });
    expect(verifyProxyToken(key, session, { ...expected, purpose: 'code' }, NOW)).toBeNull();
    expect(verifyProxyToken(key, code, { ...expected, purpose: 'session' }, NOW)).toBeNull();
  });

  it('refuses another application, another tenant, another key, an expired or altered token', () => {
    const token = signProxyToken(key, { ...base, purpose: 'session', expiresAt: later });
    const check = (value: string | undefined, over: object = {}, k = key, now = NOW) =>
      verifyProxyToken(k, value, { ...expected, purpose: 'session', ...over }, now);

    expect(check(token)).not.toBeNull();
    expect(check(token, { applicationId: base.userId })).toBeNull();
    expect(check(token, { tenantId: base.userId })).toBeNull();
    expect(check(token, {}, proxyTokenKey('t'.repeat(32)))).toBeNull();
    expect(check(token, {}, key, later.getTime())).toBeNull();
    expect(check(`${token}x`)).toBeNull();
    expect(check(token.replace('v1.', 'v2.'))).toBeNull();
    expect(check(undefined)).toBeNull();
    expect(check('')).toBeNull();
    expect(check('a.b')).toBeNull();
    expect(check('x'.repeat(5000))).toBeNull();
  });
});

describe('proxy settings', () => {
  it('keeps an external URL as an origin', () => {
    expect(normalizeProxyExternalUrl(' https://Wiki.Example.com/ ')).toBe('https://wiki.example.com');
    expect(normalizeProxyExternalUrl('http://app.internal:8080')).toBe('http://app.internal:8080');
    expect(normalizeProxyExternalUrl('https://wiki.example.com:443')).toBe('https://wiki.example.com');
  });

  it.each(['wiki.example.com', 'https://wiki.example.com/app', 'https://wiki.example.com/?a=1', 'https://a:b@wiki.example.com', 'javascript:alert(1)', ''])(
    'refuses %j as an external URL',
    (value) => {
      expect(() => normalizeProxyExternalUrl(value)).toThrow(ProxyConfigError);
    },
  );

  it('refuses reserved, malformed and repeated header names', () => {
    const headers = { ...PROXY_HEADER_DEFAULTS };
    expect(() => validateProxyHeaders(headers)).not.toThrow();
    for (const name of ['Cookie', 'Host', 'Authorization', 'X-Forwarded-User', 'X-Syntra-Proxy-Secret', 'Sec-Fetch-Site', 'a b', 'x:y', '', 'Remote-Email']) {
      expect(() => validateProxyHeaders({ ...headers, userHeader: name }), name).toThrow(ProxyConfigError);
    }
  });

  it('names the session cookie __Host- on https only', () => {
    expect(proxyCookieName(base.applicationId, 'https://wiki.example.com')).toBe('__Host-syntra_proxy_222222222222');
    expect(proxyCookieName(base.applicationId, 'http://wiki.internal')).toBe('syntra_proxy_222222222222');
  });

  it('checks a proxy secret against its digest only', () => {
    const { secret, hash } = newProxySecret();
    expect(hash).toBe(hashProxySecret(secret));
    expect(proxySecretMatches(secret, hash)).toBe(true);
    expect(proxySecretMatches(`${secret}x`, hash)).toBe(false);
    expect(proxySecretMatches(hash, hash)).toBe(false);
    expect(proxySecretMatches(undefined, hash)).toBe(false);
    expect(proxySecretMatches('', hash)).toBe(false);
    expect(newProxySecret().secret).not.toBe(secret);
  });
});
