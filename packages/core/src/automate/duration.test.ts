import { describe, expect, it } from 'vitest';
import {
  MAX_DURATION_MINUTES,
  applyShortening,
  describeMinutes,
  durationPolicyProblem,
  grantInForce,
  grantWindow,
  isShortGrant,
  resolveRequestedDuration,
  wholeDays,
  type DurationPolicy,
} from './duration.js';

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const NOW = day('2026-06-15');
const HOUR = 60;
const DAY = 1440;

const policy = (over: Partial<DurationPolicy> = {}): DurationPolicy => ({
  durationMode: 'requesterChoice',
  defaultDurationMinutes: 30 * DAY,
  maxDurationMinutes: 90 * DAY,
  ...over,
});

describe('resolveRequestedDuration', () => {
  it('gives a permanent product no end date, whatever the requester asked for', () => {
    expect(
      resolveRequestedDuration(
        policy({ durationMode: 'permanent', defaultDurationMinutes: null, maxDurationMinutes: null }),
        365 * DAY,
      ),
    ).toEqual({ ok: true, minutes: null });
  });

  it('gives a fixed product its own duration, ignoring the request', () => {
    expect(
      resolveRequestedDuration(
        policy({ durationMode: 'fixed', defaultDurationMinutes: 4 * HOUR, maxDurationMinutes: null }),
        90 * DAY,
      ),
    ).toEqual({ ok: true, minutes: 4 * HOUR });
  });

  it('defaults requesterChoice to the product default when nothing was asked', () => {
    expect(resolveRequestedDuration(policy(), null)).toEqual({ ok: true, minutes: 30 * DAY });
  });

  it('accepts hours as well as days', () => {
    expect(resolveRequestedDuration(policy(), 4 * HOUR)).toEqual({ ok: true, minutes: 240 });
    expect(resolveRequestedDuration(policy(), 90)).toEqual({ ok: true, minutes: 90 });
  });

  it('accepts exactly 60 minutes and refuses 59', () => {
    expect(resolveRequestedDuration(policy(), 60)).toEqual({ ok: true, minutes: 60 });
    const under = resolveRequestedDuration(policy(), 59);
    expect(under).toEqual({ ok: false, message: 'Minimum is 1 hour.' });
  });

  it('accepts exactly the cap and refuses one minute beyond it', () => {
    // The boundary, both sides. The cap is validated on the form and AGAIN at
    // submission, and a form is not a control.
    const capped = policy({ maxDurationMinutes: 8 * HOUR, defaultDurationMinutes: null });
    expect(resolveRequestedDuration(capped, 8 * HOUR)).toEqual({ ok: true, minutes: 480 });
    expect(resolveRequestedDuration(capped, 8 * HOUR + 1)).toEqual({
      ok: false,
      message: 'Maximum is 8 hours.',
    });
    expect(resolveRequestedDuration(policy(), 91 * DAY)).toEqual({
      ok: false,
      message: 'Maximum is 90 days.',
    });
  });

  it('refuses zero, a negative, a fraction, and more than ten years', () => {
    for (const minutes of [0, -60, 90.5, MAX_DURATION_MINUTES + 1]) {
      expect(
        resolveRequestedDuration(policy({ maxDurationMinutes: null }), minutes).ok,
      ).toBe(false);
    }
  });

  it('asks for a duration when there is neither a request nor a default', () => {
    expect(
      resolveRequestedDuration(policy({ defaultDurationMinutes: null }), null),
    ).toEqual({ ok: false, message: 'Enter how long this is needed for.' });
  });
});

describe('durationPolicyProblem', () => {
  it('accepts every coherent policy', () => {
    expect(durationPolicyProblem(policy())).toBeNull();
    expect(
      durationPolicyProblem({ durationMode: 'permanent', defaultDurationMinutes: null, maxDurationMinutes: null }),
    ).toBeNull();
    expect(
      durationPolicyProblem({ durationMode: 'fixed', defaultDurationMinutes: 60, maxDurationMinutes: null }),
    ).toBeNull();
  });

  it('refuses a fixed product with no duration and requesterChoice with no cap', () => {
    expect(
      durationPolicyProblem({ durationMode: 'fixed', defaultDurationMinutes: null, maxDurationMinutes: null }),
    ).toBe('Enter the duration for a fixed product.');
    expect(
      durationPolicyProblem({ durationMode: 'requesterChoice', defaultDurationMinutes: null, maxDurationMinutes: null }),
    ).toBe('Enter the maximum duration.');
  });

  it('refuses a default under an hour, and one longer than the cap', () => {
    expect(durationPolicyProblem(policy({ defaultDurationMinutes: 30 }))).toBe('Minimum is 1 hour.');
    expect(
      durationPolicyProblem(policy({ defaultDurationMinutes: 9 * HOUR, maxDurationMinutes: 8 * HOUR })),
    ).toBe('Default duration is longer than the maximum.');
  });
});

describe('applyShortening', () => {
  it('lets an approver shorten, to hours as well as days', () => {
    expect(applyShortening(90 * DAY, 21 * DAY)).toEqual({ ok: true, minutes: 21 * DAY });
    expect(applyShortening(8 * HOUR, 2 * HOUR)).toEqual({ ok: true, minutes: 120 });
  });

  it('refuses to lengthen', () => {
    const result = applyShortening(21 * DAY, 90 * DAY);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.message).toContain('shorten');
  });

  it('refuses to shorten below an hour', () => {
    expect(applyShortening(8 * HOUR, 30)).toEqual({ ok: false, message: 'Minimum is 1 hour.' });
  });

  it('refuses to put an end date on a permanent grant', () => {
    expect(applyShortening(null, 30 * DAY).ok).toBe(false);
  });

  it('is a no-op when the approver shortened nothing', () => {
    expect(applyShortening(30 * DAY, null)).toEqual({ ok: true, minutes: 30 * DAY });
    expect(applyShortening(null, null)).toEqual({ ok: true, minutes: null });
  });
});

describe('wholeDays and describeMinutes', () => {
  it('mirrors whole days only', () => {
    expect(wholeDays(30 * DAY)).toBe(30);
    expect(wholeDays(4 * HOUR)).toBeNull();
    expect(wholeDays(null)).toBeNull();
  });

  it('names the largest whole unit', () => {
    expect(describeMinutes(DAY)).toBe('1 day');
    expect(describeMinutes(4 * HOUR)).toBe('4 hours');
    expect(describeMinutes(90)).toBe('90 minutes');
  });
});

describe('grantWindow', () => {
  it('starts now and ends the requested number of days later', () => {
    expect(
      grantWindow({ now: NOW, minutes: 30 * DAY, requestedStartsAt: null, earliestContractStart: null }),
    ).toEqual({ startsAt: NOW, endsAt: day('2026-07-15'), scheduled: false });
  });

  it('ends a 4-hour grant four hours later', () => {
    expect(
      grantWindow({ now: NOW, minutes: 4 * HOUR, requestedStartsAt: null, earliestContractStart: null })
        .endsAt,
    ).toEqual(new Date('2026-06-15T04:00:00Z'));
  });

  it('has no end date for a permanent grant', () => {
    expect(
      grantWindow({ now: NOW, minutes: null, requestedStartsAt: null, earliestContractStart: null }),
    ).toEqual({ startsAt: NOW, endsAt: null, scheduled: false });
  });

  it('schedules from a future contract start, and measures the duration from there', () => {
    expect(
      grantWindow({
        now: NOW,
        minutes: 30 * DAY,
        requestedStartsAt: null,
        earliestContractStart: day('2026-07-01'),
      }),
    ).toEqual({ startsAt: day('2026-07-01'), endsAt: day('2026-07-31'), scheduled: true });
  });

  it('ignores a contract start in the past', () => {
    expect(
      grantWindow({
        now: NOW,
        minutes: 7 * DAY,
        requestedStartsAt: null,
        earliestContractStart: day('2020-01-01'),
      }).startsAt,
    ).toEqual(NOW);
  });

  it('takes the later of a requested start and a future contract start', () => {
    expect(
      grantWindow({
        now: NOW,
        minutes: null,
        requestedStartsAt: day('2026-08-01'),
        earliestContractStart: day('2026-07-01'),
      }).startsAt,
    ).toEqual(day('2026-08-01'));
  });
});

describe('isShortGrant', () => {
  it('is true under 24 hours and false from 24 hours or with no end', () => {
    expect(isShortGrant({ startsAt: NOW, endsAt: new Date(NOW.getTime() + 4 * 3_600_000) })).toBe(true);
    expect(isShortGrant({ startsAt: NOW, endsAt: day('2026-06-16') })).toBe(false);
    expect(isShortGrant({ startsAt: NOW, endsAt: null })).toBe(false);
  });
});

describe('grantInForce', () => {
  const grant = { startsAt: day('2026-06-01'), endsAt: day('2026-06-15') };

  it('is in force the day before the end date', () => {
    expect(grantInForce(grant, day('2026-06-14'))).toBe(true);
  });

  it('is in force at the instant of the end date and not after it', () => {
    expect(grantInForce(grant, day('2026-06-15'))).toBe(false);
    expect(grantInForce(grant, new Date('2026-06-14T23:59:59Z'))).toBe(true);
  });

  it('is not in force before it starts', () => {
    expect(grantInForce(grant, day('2026-05-31'))).toBe(false);
    expect(grantInForce(grant, day('2026-06-01'))).toBe(true);
  });

  it('never ends when there is no end date', () => {
    expect(grantInForce({ startsAt: day('2020-01-01'), endsAt: null }, NOW)).toBe(true);
  });
});
