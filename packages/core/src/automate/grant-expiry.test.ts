import { describe, expect, it } from 'vitest';
import { grantExpiryHoldReason } from './grant-expiry.js';

const hold = (due: number, inForce: number, minimum = 25, thresholdPercent = 10) =>
  grantExpiryHoldReason({ due, inForce, minimum, thresholdPercent });

describe('grantExpiryHoldReason', () => {
  it('never holds at or below the minimum, whatever the share', () => {
    // 1 of 8 grants is 12.5%: a percentage alone would hold every expiry in a
    // small tenant.
    expect(hold(1, 8)).toBeNull();
    expect(hold(25, 25)).toBeNull();
  });

  it('holds above the minimum when the share reaches the threshold', () => {
    expect(hold(30, 300)).toBe(
      '30 of 300 grants in force are past their end (10.0%, threshold 10% and more than 25)',
    );
    expect(hold(26, 26)).not.toBeNull();
  });

  it('does not hold above the minimum when the share is small', () => {
    expect(hold(30, 10_000)).toBeNull();
  });

  it('follows the tenant settings', () => {
    expect(hold(6, 6, 5)).not.toBeNull();
    expect(hold(30, 100, 25, 50)).toBeNull();
  });
});
