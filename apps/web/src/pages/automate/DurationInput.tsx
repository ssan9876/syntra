import { Field, Select, type Translate } from '@syntra/ui';
import type { MessageKey } from '../../i18n/catalog.js';
import { useT } from '../../i18n/LocaleProvider.js';

/**
 * Access durations as people type them: an amount and a unit, hours or days.
 * The API takes minutes; these helpers convert both ways.
 */

export type DurationUnit = 'hours' | 'days';

export interface DurationValue {
  amount: string;
  unit: DurationUnit;
}

const MINUTES = { hours: 60, days: 1440 } as const;

export const EMPTY_DURATION: DurationValue = { amount: '', unit: 'days' };

/**
 * Minutes for the API. Null for an empty box. A box that does not hold a
 * number gives NaN, which the API refuses with a message, rather than a value
 * quietly guessed here.
 */
export function toMinutes(value: DurationValue): number | null {
  if (value.amount.trim() === '') return null;
  return Math.round(Number(value.amount) * MINUTES[value.unit]);
}

/** The largest unit that holds the value exactly; days when it is empty. */
export function fromMinutes(minutes: number | null): DurationValue {
  if (minutes === null) return EMPTY_DURATION;
  if (minutes % MINUTES.days === 0) return { amount: String(minutes / MINUTES.days), unit: 'days' };
  return { amount: String(minutes / MINUTES.hours), unit: 'hours' };
}

/** `4 hours`, `30 days`, `90 minutes`, in the reader's language. */
export function formatDuration(t: Translate<MessageKey>, minutes: number): string {
  if (minutes % MINUTES.days === 0) return t.plural('duration.days', minutes / MINUTES.days);
  if (minutes % MINUTES.hours === 0) return t.plural('duration.hours', minutes / MINUTES.hours);
  return t.plural('duration.minutes', minutes);
}

/**
 * What is left of a grant, in the largest whole unit: days from a day,
 * hours from an hour, minutes below that. Rounded down, so "1 hour left"
 * never means 59 minutes.
 */
export function timeLeft(t: Translate<MessageKey>, endsAt: Date, now: Date): string {
  const minutes = Math.floor((endsAt.getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return t('duration.ending');
  if (minutes >= MINUTES.days) return t.plural('duration.left_days', Math.floor(minutes / MINUTES.days));
  if (minutes >= MINUTES.hours) {
    return t.plural('duration.left_hours', Math.floor(minutes / MINUTES.hours));
  }
  return t.plural('duration.left_minutes', minutes);
}

export function DurationInput({
  label,
  value,
  onChange,
  error,
}: {
  label: string;
  value: DurationValue;
  onChange(next: DurationValue): void;
  error?: string | undefined;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-start gap-3">
      <Field
        className="min-w-0 flex-1"
        label={label}
        type="number"
        min={1}
        inputMode="numeric"
        value={value.amount}
        onChange={(amount) => onChange({ ...value, amount })}
        error={error}
      />
      <Select
        className="w-32"
        label={t('duration.unit')}
        value={value.unit}
        onChange={(unit) => onChange({ ...value, unit: unit as DurationUnit })}
        options={[
          { value: 'hours', label: t('duration.unit_hours') },
          { value: 'days', label: t('duration.unit_days') },
        ]}
      />
    </div>
  );
}
