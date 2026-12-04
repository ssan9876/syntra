import { describe, expect, it } from 'vitest';
import { appPasswordPublicId, generateAppPassword } from './app-password-service.js';
import { LDAP_THROTTLE, blockDurationMs, ldapThrottleKeys } from './ldap-throttle.js';
import { LdapConfigError, defaultBaseDn, validateAttributeMapping } from './ldap-config-service.js';

describe('generateAppPassword', () => {
  it('makes sap_<public id>_<25 characters in groups of five> from an unambiguous alphabet', () => {
    const { password, publicId } = generateAppPassword();
    expect(password).toMatch(/^sap_[a-hjkmnp-z1-9]{8}_[a-hjkmnp-z1-9]{5}(-[a-hjkmnp-z1-9]{5}){4}$/);
    expect(password.startsWith(`sap_${publicId}_`)).toBe(true);
    expect(appPasswordPublicId(password)).toBe(publicId);
    expect(generateAppPassword().password).not.toBe(password);
  });

  it('reads a public id only from a value of the exact shape', () => {
    for (const value of ['', 'hunter2', 'sap_abcd1234', 'sap_ABCD1234_aaaaa-aaaaa-aaaaa-aaaaa-aaaaa', 'sap_abcd1234_aaaaa-aaaaa', 'xsap_abcd1234_aaaaa-aaaaa-aaaaa-aaaaa-aaaaa']) {
      expect(appPasswordPublicId(value), value).toBeNull();
    }
  });
});

describe('LDAP settings rules', () => {
  it('defaults the base DN to the tenant, then under it', () => {
    expect(defaultBaseDn('acme', 'nas', () => false)).toBe('dc=acme,dc=syntra');
    expect(defaultBaseDn('acme', 'nas', () => true)).toBe('dc=nas,dc=acme,dc=syntra');
    expect(defaultBaseDn('Acme Corp', 'nas', () => false)).toBe('dc=acme-corp,dc=syntra');
  });

  it('validates the attribute mapping', () => {
    expect(() => validateAttributeMapping({ uid: 'login' })).toThrow(LdapConfigError);
    expect(() => validateAttributeMapping({ memberOf: 'email' })).toThrow(LdapConfigError);
    expect(() => validateAttributeMapping({ mail: 'password' })).toThrow(LdapConfigError);
    expect(() => validateAttributeMapping({ 'bad name': 'email' })).toThrow(LdapConfigError);
    expect(() => validateAttributeMapping({ mail: 'email', MAIL: 'email' })).toThrow(LdapConfigError);
    expect(validateAttributeMapping({ employeeNumber: 'externalId' })).toEqual({ employeeNumber: 'externalId' });
  });
});

describe('LDAP bind throttle rules', () => {
  it('doubles the block with each trip, up to an hour', () => {
    expect(blockDurationMs(0)).toBe(60_000);
    expect(blockDurationMs(1)).toBe(120_000);
    expect(blockDurationMs(3)).toBe(480_000);
    expect(blockDurationMs(20)).toBe(LDAP_THROTTLE.maxBlockMs);
  });

  it('keys a login per application, case-insensitively, and holds neither login nor address in the clear', () => {
    const a = ldapThrottleKeys({ login: 'Jane', applicationId: 'app-1', sourceIp: '192.0.2.1' });
    const b = ldapThrottleKeys({ login: 'jane', applicationId: 'app-1', sourceIp: '192.0.2.9' });
    const c = ldapThrottleKeys({ login: 'jane', applicationId: 'app-2', sourceIp: '192.0.2.1' });
    expect(a.login).toBe(b.login);
    expect(a.login).not.toBe(c.login);
    expect(a.address).toBe(c.address);
    expect(a.address).not.toBe(b.address);
    expect(`${a.login}${a.address}`).not.toMatch(/jane|192/i);
  });
});
