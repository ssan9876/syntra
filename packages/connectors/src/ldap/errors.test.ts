import {
  AdminLimitExceededError,
  AlreadyExistsError,
  BusyError,
  ConstraintViolationError,
  InsufficientAccessError,
  InvalidCredentialsError,
  NoSuchAttributeError,
  NoSuchObjectError,
  ObjectClassViolationError,
  StrongAuthRequiredError,
  TypeOrValueExistsError,
  UnavailableError,
  UnwillingToPerformError,
} from 'ldapts';
import { describe, expect, it } from 'vitest';
import { classifyLdapError, isAlreadyInRequestedState } from '../ad/connector.js';
import { ldapFault } from './errors.js';
import { classifyWritebackError } from './writeback.js';

const nodeError = (code: string, message = code) => Object.assign(new Error(message), { code });

describe('ldapFault', () => {
  it('classifies the real ldapts classes by their result code', () => {
    expect(ldapFault(new AlreadyExistsError())).toBe('exists');
    expect(ldapFault(new TypeOrValueExistsError())).toBe('exists');
    expect(ldapFault(new NoSuchObjectError())).toBe('no_such_object');
    expect(ldapFault(new NoSuchAttributeError())).toBe('no_such_attribute');
    expect(ldapFault(new InvalidCredentialsError())).toBe('invalid_credentials');
    expect(ldapFault(new InsufficientAccessError())).toBe('access');
    expect(ldapFault(new StrongAuthRequiredError())).toBe('access');
    expect(ldapFault(new ConstraintViolationError())).toBe('constraint');
    expect(ldapFault(new UnwillingToPerformError())).toBe('unwilling');
    expect(ldapFault(new BusyError())).toBe('busy');
    expect(ldapFault(new UnavailableError())).toBe('busy');
    expect(ldapFault(new AdminLimitExceededError())).toBe('admin_limit');
    expect(ldapFault(new ObjectClassViolationError())).toBe('other_ldap');
  });

  it('decides by the result code, not the server message', () => {
    // A message naming another failure does not move it.
    expect(ldapFault(new NoSuchObjectError('timeout while the entry already exists'))).toBe('no_such_object');
  });

  it('classifies Node and TLS codes as network', () => {
    for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
      expect(ldapFault(nodeError(code)), code).toBe('network');
    }
  });

  it('falls back to the message for an error with no code', () => {
    expect(ldapFault(new Error('Connection timeout'))).toBe('network');
    expect(ldapFault(new Error('unable to verify the first certificate'))).toBe('network');
    expect(ldapFault(new Error("00002071: samldb: samAccountName 'x' already in use!"))).toBe('exists');
    expect(ldapFault(new Error('something nobody has seen'))).toBe('unknown');
    expect(ldapFault('a string')).toBe('unknown');
  });
});

describe('the two mappers', () => {
  it('maps a grant that is already in place to conflict, not rejected', () => {
    // `attributeorvalueexists` matched no ldapts class name, so a real
    // TypeOrValueExistsError used to be a permanent `rejected`.
    expect(classifyLdapError(new TypeOrValueExistsError())).toBe('conflict');
  });

  it('reads a grant or revoke already in place from the class, whatever the server wrote', () => {
    expect(isAlreadyInRequestedState('grant_entitlement', new TypeOrValueExistsError('00002083: AtrErr: DSID-03151818'))).toBe(true);
    expect(isAlreadyInRequestedState('revoke_entitlement', new NoSuchAttributeError('00002080: AtrErr: DSID-03151F8A'))).toBe(true);
    expect(isAlreadyInRequestedState('grant_entitlement', new NoSuchAttributeError('x'))).toBe(false);
  });

  it('maps the target failures', () => {
    expect(classifyLdapError(new BusyError())).toBe('transient');
    expect(classifyLdapError(new AdminLimitExceededError())).toBe('throttled');
    expect(classifyLdapError(new ConstraintViolationError())).toBe('rejected');
    expect(classifyLdapError(nodeError('ECONNRESET'))).toBe('transient');
    expect(classifyLdapError(new NoSuchObjectError())).toBe('not_found');
  });

  it('maps the write-back failures', () => {
    expect(classifyWritebackError(new InvalidCredentialsError())).toBe('wrong_password');
    expect(classifyWritebackError(new ConstraintViolationError('0000052D: password policy'))).toBe('policy');
    expect(classifyWritebackError(new UnwillingToPerformError())).toBe('policy');
    expect(classifyWritebackError(new InsufficientAccessError())).toBe('unauthorized');
    expect(classifyWritebackError(new NoSuchObjectError())).toBe('not_found');
    expect(classifyWritebackError(nodeError('ENOTFOUND'))).toBe('transient');
    expect(classifyWritebackError(new ObjectClassViolationError())).toBe('transient');
  });
});
