export type DurationMode = 'permanent' | 'fixed' | 'requesterChoice';

/** The shortest grant a product may set or a person may ask for. */
export const MIN_DURATION_MINUTES = 60;
/** The longest: ten years, the cap the day fields always had. */
export const MAX_DURATION_MINUTES = 3650 * 1440;
export const MINUTES_PER_DAY = 1440;
/**
 * Grants shorter than this are "short": the five-minute tick ends them and
 * warns their holder shortly before, instead of the nightly sweep and the
 * day-based warnings.
 */
export const SHORT_GRANT_MINUTES = MINUTES_PER_DAY;
/** How long before a short grant ends its holder is warned. */
export const SHORT_GRANT_WARNING_MINUTES = 15;

export interface DurationPolicy {
  durationMode: DurationMode;
  defaultDurationMinutes: number | null;
  maxDurationMinutes: number | null;
}

export type DurationOutcome =
  | { ok: true; minutes: number | null }
  | { ok: false; message: string };

/**
 * The value written to a deprecated `...Days` column beside its minutes.
 *
 * Exact or nothing: a 4-hour grant has no whole number of days, and rounding
 * it up to 1 would tell an old reader the grant lasts six times longer than
 * it does.
 */
export function wholeDays(minutes: number | null): number | null {
  if (minutes === null || minutes % MINUTES_PER_DAY !== 0) return null;
  return minutes / MINUTES_PER_DAY;
}

/** `4 hours`, `90 minutes`, `30 days`, for an English message. */
export function describeMinutes(minutes: number): string {
  const unit = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  if (minutes % MINUTES_PER_DAY === 0) return unit(minutes / MINUTES_PER_DAY, 'day', 'days');
  if (minutes % 60 === 0) return unit(minutes / 60, 'hour', 'hours');
  return unit(minutes, 'minute', 'minutes');
}

/** Why a duration is not acceptable, or null when it is. */
export function durationLengthProblem(minutes: number): string | null {
  if (!Number.isInteger(minutes)) return 'Enter a whole number of minutes.';
  if (minutes < MIN_DURATION_MINUTES) return 'Minimum is 1 hour.';
  if (minutes > MAX_DURATION_MINUTES) return 'Maximum is 3650 days.';
  return null;
}

/**
 * What duration a submission actually gets, in minutes.
 *
 * `permanent` ignores the request entirely -- there is no end date to argue
 * about. `fixed` ignores it too, because the product decided. Only
 * `requesterChoice` reads it, and the cap is checked HERE as well as on the
 * form, because a form is a convenience and not a control.
 */
export function resolveRequestedDuration(
  policy: DurationPolicy,
  requestedMinutes: number | null,
): DurationOutcome {
  if (policy.durationMode === 'permanent') return { ok: true, minutes: null };
  if (policy.durationMode === 'fixed') {
    return { ok: true, minutes: policy.defaultDurationMinutes };
  }

  const minutes = requestedMinutes ?? policy.defaultDurationMinutes;
  if (minutes === null) return { ok: false, message: 'Enter how long this is needed for.' };
  const invalid = durationLengthProblem(minutes);
  if (invalid !== null) return { ok: false, message: invalid };
  if (policy.maxDurationMinutes !== null && minutes > policy.maxDurationMinutes) {
    return { ok: false, message: `Maximum is ${describeMinutes(policy.maxDurationMinutes)}.` };
  }
  return { ok: true, minutes };
}

/**
 * Whether a product's own duration settings hold together. The database
 * CHECK says the same; this says it in words before the write.
 */
export function durationPolicyProblem(policy: DurationPolicy): string | null {
  for (const value of [policy.defaultDurationMinutes, policy.maxDurationMinutes]) {
    if (value === null) continue;
    const invalid = durationLengthProblem(value);
    if (invalid !== null) return invalid;
  }
  if (policy.durationMode === 'fixed' && policy.defaultDurationMinutes === null) {
    return 'Enter the duration for a fixed product.';
  }
  if (policy.durationMode === 'requesterChoice' && policy.maxDurationMinutes === null) {
    return 'Enter the maximum duration.';
  }
  if (
    policy.defaultDurationMinutes !== null &&
    policy.maxDurationMinutes !== null &&
    policy.defaultDurationMinutes > policy.maxDurationMinutes
  ) {
    return 'Default duration is longer than the maximum.';
  }
  return null;
}

/**
 * An approver may SHORTEN a duration when deciding, and may not lengthen it.
 *
 * Shortening a permanent grant is refused rather than honoured: `null` to
 * thirty days is not a shortening, it is a change to the product's
 * `durationMode` made one request at a time, and that is a catalog decision.
 */
export function applyShortening(
  minutes: number | null,
  shortenedToMinutes: number | null,
): DurationOutcome {
  if (shortenedToMinutes === null) return { ok: true, minutes };
  const invalid = durationLengthProblem(shortenedToMinutes);
  if (invalid !== null) return { ok: false, message: invalid };
  if (minutes === null) {
    return {
      ok: false,
      message: 'Access is permanent and cannot be shortened. Approve or refuse it.',
    };
  }
  if (shortenedToMinutes > minutes) {
    return { ok: false, message: 'You can shorten the duration, not lengthen it.' };
  }
  return { ok: true, minutes: shortenedToMinutes };
}

/**
 * A grant's end for a message: the date for a grant of a day or more, the
 * date and the UTC time for a shorter one, where the hour is the point.
 */
export function grantEndText(grant: { startsAt: Date; endsAt: Date }): string {
  const date = grant.endsAt.toDateString();
  if (!isShortGrant(grant)) return date;
  return `${date} ${grant.endsAt.toISOString().slice(11, 16)} UTC`;
}

/** Whether a grant's window is shorter than a day. A null end is permanent. */
export function isShortGrant(grant: { startsAt: Date; endsAt: Date | null }): boolean {
  if (grant.endsAt === null) return false;
  return grant.endsAt.getTime() - grant.startsAt.getTime() < SHORT_GRANT_MINUTES * 60_000;
}

export interface GrantWindowInput {
  now: Date;
  /** Null for a permanent grant. */
  minutes: number | null;
  /** A start the requester deliberately chose. */
  requestedStartsAt: Date | null;
  /** The subject's earliest contract start, when that is in the future. */
  earliestContractStart: Date | null;
}

/**
 * When a grant runs.
 *
 * A grant starts at the moment of fulfilment, or a later date the requester
 * chose, or the subject's contract start where that is in the future --
 * whichever is latest. The last case is the pre-hire: the grant is
 * `scheduled`, confers nothing, and becomes `pending` on the day.
 *
 * The duration is measured from `startsAt`, not from now. Thirty days of a
 * pre-hire's access are thirty days of employment, not thirty days of waiting.
 * Plain millisecond arithmetic, as `addDays` in Provision's planner does: a
 * day is 1440 minutes whatever the wall clock does at a DST change.
 */
export function grantWindow(input: GrantWindowInput): {
  startsAt: Date;
  endsAt: Date | null;
  scheduled: boolean;
} {
  const candidates = [input.now];
  if (input.requestedStartsAt !== null && input.requestedStartsAt > input.now) {
    candidates.push(input.requestedStartsAt);
  }
  if (input.earliestContractStart !== null && input.earliestContractStart > input.now) {
    candidates.push(input.earliestContractStart);
  }
  const startsAt = candidates.reduce((a, b) => (a > b ? a : b));

  return {
    startsAt,
    endsAt:
      input.minutes === null ? null : new Date(startsAt.getTime() + input.minutes * 60_000),
    scheduled: startsAt > input.now,
  };
}

/**
 * Whether a grant's window covers `now`.
 *
 * `startsAt` is inclusive and `endsAt` is exclusive: the end date is the
 * moment access stops. This is the boundary the nightly sweep reads, and
 * getting it the other way round leaves everybody holding their access for one
 * extra day.
 */
export function grantInForce(
  grant: { startsAt: Date; endsAt: Date | null },
  now: Date,
): boolean {
  if (now < grant.startsAt) return false;
  return grant.endsAt === null || now < grant.endsAt;
}
