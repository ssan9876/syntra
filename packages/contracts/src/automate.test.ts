import { describe, expect, it } from 'vitest';
import {
  DEPRECATED_DURATION_FIELDS,
  decideRequestBody,
  delegatedGrantBody,
  productBody,
  submitRequestBody,
} from './automate.js';

const PRODUCT = {
  name: 'Prod AWS admin',
  slug: 'prod-aws-admin',
  kind: 'targetEntitlement',
  grants: [
    {
      resourceType: 'entitlement',
      resourceId: '00000000-0000-4000-8000-000000000001',
      targetSystemId: '00000000-0000-4000-8000-000000000002',
    },
  ],
  audienceCondition: { all: [] },
  workflowId: '00000000-0000-4000-8000-000000000003',
  durationMode: 'requesterChoice',
};

const REQUEST = { productId: '00000000-0000-4000-8000-000000000001' };

describe('durations in the automate contracts', () => {
  it('reads minutes, hours, or the deprecated days into minutes', () => {
    expect(submitRequestBody.parse({ ...REQUEST, requestedDurationMinutes: 90 }).requestedDurationMinutes).toBe(90);
    expect(submitRequestBody.parse({ ...REQUEST, requestedDurationHours: 4 }).requestedDurationMinutes).toBe(240);
    expect(submitRequestBody.parse({ ...REQUEST, requestedDurationDays: 2 }).requestedDurationMinutes).toBe(2880);
    expect(submitRequestBody.parse(REQUEST).requestedDurationMinutes).toBeNull();
  });

  it('drops the hour and day fields from what the handler sees', () => {
    const parsed = submitRequestBody.parse({ ...REQUEST, requestedDurationHours: 4 });
    expect(parsed).not.toHaveProperty('requestedDurationHours');
    expect(parsed).not.toHaveProperty('requestedDurationDays');
  });

  it('refuses fewer than 60 minutes', () => {
    const result = submitRequestBody.safeParse({ ...REQUEST, requestedDurationMinutes: 59 });
    expect(result.success).toBe(false);
  });

  it('accepts two fields that agree and refuses two that do not, naming the field', () => {
    expect(
      submitRequestBody.parse({ ...REQUEST, requestedDurationHours: 24, requestedDurationDays: 1 })
        .requestedDurationMinutes,
    ).toBe(1440);
    const result = submitRequestBody.safeParse({
      ...REQUEST,
      requestedDurationMinutes: 240,
      requestedDurationDays: 1,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['requestedDurationDays']);
  });

  it('takes a product read straight back: null days beside a 4-hour duration', () => {
    const parsed = productBody.parse({
      ...PRODUCT,
      defaultDurationMinutes: 240,
      defaultDurationDays: null,
      maxDurationMinutes: 2880,
      maxDurationDays: 2,
    });
    expect(parsed.defaultDurationMinutes).toBe(240);
    expect(parsed.maxDurationMinutes).toBe(2880);
    // A day value that is not null still has to agree.
    expect(
      productBody.safeParse({ ...PRODUCT, maxDurationMinutes: 2880, maxDurationDays: 3 }).success,
    ).toBe(false);
  });

  it('reads a product default and cap in hours', () => {
    const parsed = productBody.parse({ ...PRODUCT, defaultDurationHours: 4, maxDurationHours: 8 });
    expect(parsed.defaultDurationMinutes).toBe(240);
    expect(parsed.maxDurationMinutes).toBe(480);
  });

  it('still reads a product written with the deprecated day fields', () => {
    const parsed = productBody.parse({ ...PRODUCT, defaultDurationDays: 30, maxDurationDays: 90 });
    expect(parsed.defaultDurationMinutes).toBe(30 * 1440);
    expect(parsed.maxDurationMinutes).toBe(90 * 1440);
  });

  it('reads a shortening and a delegated grant in hours', () => {
    expect(
      decideRequestBody.parse({ decision: 'approve', shortenedToHours: 2 }).shortenedToMinutes,
    ).toBe(120);
    expect(
      delegatedGrantBody.parse({
        subjectPersonIds: ['00000000-0000-4000-8000-000000000001'],
        justification: 'Cover for the release',
        durationHours: 4,
      }).durationMinutes,
    ).toBe(240);
  });

  it('still asks for a reason on a refusal', () => {
    expect(decideRequestBody.safeParse({ decision: 'reject', comment: ' ' }).success).toBe(false);
  });

  it('lists every deprecated day field with six months of notice', () => {
    for (const field of DEPRECATED_DURATION_FIELDS) {
      const since = new Date(`${field.since}T00:00:00Z`);
      since.setUTCMonth(since.getUTCMonth() + 6);
      expect(new Date(`${field.sunset}T00:00:00Z`).getTime()).toBeGreaterThanOrEqual(since.getTime());
    }
    expect(DEPRECATED_DURATION_FIELDS.map((f) => f.field)).toEqual([
      'defaultDurationDays',
      'maxDurationDays',
      'requestedDurationDays',
      'shortenedToDays',
      'durationDays',
    ]);
  });
});
