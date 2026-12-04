import { describe, expect, it } from 'vitest';
import { generateAppPassword } from './app-password-service.js';
import { LdapConfigError, defaultBaseDn, validateAttributeMapping } from './ldap-config-service.js';

describe('generateAppPassword', () => {
  it('makes 25 characters in groups of five from an unambiguous alphabet', () => {
    const pw = generateAppPassword();
    expect(pw).toMatch(/^[a-hjkmnp-z1-9]{5}(-[a-hjkmnp-z1-9]{5}){4}$/);
    expect(generateAppPassword()).not.toBe(pw);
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
