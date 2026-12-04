import { describe, expect, it } from 'vitest';
import {
  grantExpiryMessage,
  grantExpiryRemovals,
  grantKey,
  type LatestGrantFact,
} from './grant-expiry.js';
import type { PlannedAction } from './types.js';

const revoke = (over: Partial<PlannedAction> = {}): PlannedAction => ({
  actionType: 'revoke_entitlement',
  personId: 'person-1',
  accountId: 'account-1',
  entitlementId: 'ent-admin',
  before: { held: true },
  after: { held: false },
  attributedRuleIds: [],
  attributedGrantIds: [],
  requiresConfirmation: false,
  revocationOrderId: null,
  message: null,
  ...over,
});

const ENDED = new Date('2026-12-04T15:00:00Z');

const removals = (
  actions: PlannedAction[],
  origin = 'request',
  latest: LatestGrantFact | null = { status: 'expired', endsAt: ENDED },
) =>
  grantExpiryRemovals({
    actions,
    holdingsByAccount: new Map([['account-1', [{ entitlementId: 'ent-admin', origin }]]]),
    latestGrants: new Map(
      latest === null ? [] : [[grantKey('person-1', 'ent-admin'), latest]],
    ),
  });

describe('grantExpiryRemovals', () => {
  it('picks the revocation of a holding an expired grant created', () => {
    const action = revoke();
    expect([...removals([action])]).toEqual([action]);
  });

  it('leaves a holding a business rule created to the guard', () => {
    expect(removals([revoke()], 'rule').size).toBe(0);
    expect(removals([revoke()], 'discovered').size).toBe(0);
  });

  it('requires the newest grant to be expired, not revoked or live', () => {
    expect(removals([revoke()], 'request', { status: 'revoked', endsAt: ENDED }).size).toBe(0);
    expect(removals([revoke()], 'request', { status: 'active', endsAt: null }).size).toBe(0);
    expect(removals([revoke()], 'request', null).size).toBe(0);
  });

  it('leaves a Govern revocation order and every other action type to the guard', () => {
    expect(removals([revoke({ revocationOrderId: 'order-1' })]).size).toBe(0);
    expect(removals([revoke({ actionType: 'disable_account' })]).size).toBe(0);
    expect(removals([revoke({ actionType: 'grant_entitlement' })]).size).toBe(0);
  });

  it('matches on the account and the entitlement, not the person alone', () => {
    expect(removals([revoke({ entitlementId: 'ent-other' })]).size).toBe(0);
    expect(removals([revoke({ accountId: 'account-2' })]).size).toBe(0);
  });
});

describe('grantExpiryMessage', () => {
  it('says when the grant ended and that it was not counted', () => {
    expect(grantExpiryMessage(ENDED)).toBe(
      'Access grant expired at 2026-12-04 15:00 UTC. Not counted toward the thresholds.',
    );
  });
});
