import { describe, expect, it } from 'vitest';
import { capabilitiesForTarget, targetConnectorCapabilities } from './capabilities.js';
import { entraIdDocument } from './http/documents/entra-id.js';

describe('target connector capabilities', () => {
  it('labels current and planned connector support without claiming unavailable integrations', () => {
    expect(targetConnectorCapabilities('activeDirectory')).toMatchObject({ readBack: true, createAccount: true, disableAccount: true });
    expect(targetConnectorCapabilities('scim2')).toMatchObject({ readBack: true, createAccount: true, manageEntitlements: true });
    expect(targetConnectorCapabilities('entraId')).toMatchObject({ available: true, readBack: true, manageEntitlements: true });
    expect(targetConnectorCapabilities('microsoft365')).toMatchObject({ available: false, readBack: false });
    expect(targetConnectorCapabilities('okta')).toMatchObject({ available: false });
  });

  it('declares delete for Active Directory and Entra ID, and per target for documents and services', () => {
    expect(targetConnectorCapabilities('activeDirectory').deleteAccount).toBe(true);
    expect(targetConnectorCapabilities('entraId').deleteAccount).toBe(true);
    expect(targetConnectorCapabilities('scim2').deleteAccount).toBe(false);
    // The ceilings. What a target may do is `capabilitiesForTarget`.
    expect(targetConnectorCapabilities('httpJson').deleteAccount).toBe(true);
    expect(targetConnectorCapabilities('remote').deleteAccount).toBe(true);
  });

  it('advertises a document delete only with account.delete and a readable enabled state', () => {
    const account = { list: { path: '/users' }, anchorAt: 'id', delete: { path: '/users/{{anchor}}' } };
    const of = (document: unknown) => capabilitiesForTarget('httpJson', { document }).deleteAccount;
    expect(of(entraIdDocument)).toBe(true);
    expect(of({ account: { ...account, fields: { status: 'active' } } })).toBe(true);
    expect(of({ account: { ...account, enabledWhen: { at: 'state', equals: 'on' } } })).toBe(true);
    // Every account would read as disabled, and so as deletable.
    expect(of({ account })).toBe(false);
    expect(of({ account: { ...account, delete: undefined, fields: { status: 'active' } } })).toBe(false);
  });

  it('advertises a service delete only for a target with deleteAccounts on', () => {
    expect(capabilitiesForTarget('remote', { baseUrl: 'https://x' }).deleteAccount).toBe(false);
    expect(capabilitiesForTarget('remote', { baseUrl: 'https://x', deleteAccounts: false }).deleteAccount).toBe(false);
    expect(capabilitiesForTarget('remote', { baseUrl: 'https://x', deleteAccounts: 'yes' }).deleteAccount).toBe(false);
    expect(capabilitiesForTarget('remote', { baseUrl: 'https://x', deleteAccounts: true })).toEqual({
      ...targetConnectorCapabilities('remote'),
      deleteAccount: true,
    });
  });

  it('derives the capabilities of an httpJson target from what its document declares', () => {
    // The shipped Entra document: create, update, disable, grant, revoke,
    // delete and a members read -- everything.
    expect(capabilitiesForTarget('httpJson', { document: entraIdDocument })).toEqual({
      available: true,
      readBack: true,
      createAccount: true,
      updateAccount: true,
      disableAccount: true,
      manageEntitlements: true,
      deleteAccount: true,
    });
    // A read-only document promises nothing it cannot do.
    expect(
      capabilitiesForTarget('httpJson', {
        document: { account: { list: { path: '/users' }, anchorAt: 'id' } },
      }),
    ).toEqual({
      available: true,
      readBack: false,
      createAccount: false,
      updateAccount: false,
      disableAccount: false,
      manageEntitlements: false,
      deleteAccount: false,
    });
    // No document at all is not a capable target.
    expect(capabilitiesForTarget('httpJson', {})).toMatchObject({ available: true, createAccount: false, readBack: false });
  });

  it('does not advertise HTTP account creation without correlation and provenance read-back', () => {
    const unsafe = {
      ...entraIdDocument,
      account: { ...entraIdDocument.account, provenance: undefined },
    };
    expect(capabilitiesForTarget('httpJson', { document: unsafe }).createAccount).toBe(false);
  });

  it('is static for every hand-written connector', () => {
    expect(capabilitiesForTarget('entraId', { tenantId: 'x' })).toEqual(targetConnectorCapabilities('entraId'));
    expect(capabilitiesForTarget('activeDirectory', {})).toEqual(targetConnectorCapabilities('activeDirectory'));
  });
});
