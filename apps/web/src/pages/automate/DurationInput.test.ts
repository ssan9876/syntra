import { describe, expect, it } from 'vitest';
import { baseValue } from '../../i18n/LocaleProvider.js';
import { formatDuration, fromMinutes, timeLeft, toMinutes } from './DurationInput.js';

const { t } = baseValue('en');
const NOW = new Date('2026-12-04T12:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

describe('toMinutes and fromMinutes', () => {
  it('converts hours and days, and an empty box to null', () => {
    expect(toMinutes({ amount: '4', unit: 'hours' })).toBe(240);
    expect(toMinutes({ amount: '2', unit: 'days' })).toBe(2880);
    expect(toMinutes({ amount: ' ', unit: 'days' })).toBeNull();
  });

  it('shows a value in the largest unit that holds it exactly', () => {
    expect(fromMinutes(2880)).toEqual({ amount: '2', unit: 'days' });
    expect(fromMinutes(240)).toEqual({ amount: '4', unit: 'hours' });
    expect(fromMinutes(36 * 60)).toEqual({ amount: '36', unit: 'hours' });
    expect(fromMinutes(null)).toEqual({ amount: '', unit: 'days' });
  });
});

describe('formatDuration', () => {
  it('names the unit with the right plural', () => {
    expect(formatDuration(t, 1440)).toBe('1 day');
    expect(formatDuration(t, 240)).toBe('4 hours');
    expect(formatDuration(t, 60)).toBe('1 hour');
    expect(formatDuration(t, 90)).toBe('90 minutes');
  });

  it('speaks the reader’s language', () => {
    expect(formatDuration(baseValue('de').t, 240)).toBe('4 Stunden');
    expect(formatDuration(baseValue('nl').t, 1440)).toBe('1 dag');
  });
});

describe('timeLeft', () => {
  it('counts down in the largest whole unit, rounded down', () => {
    expect(timeLeft(t, later(3 * 1440 + 5), NOW)).toBe('3 days left');
    expect(timeLeft(t, later(119), NOW)).toBe('1 hour left');
    expect(timeLeft(t, later(240), NOW)).toBe('4 hours left');
    expect(timeLeft(t, later(1), NOW)).toBe('1 minute left');
    expect(timeLeft(t, later(14), NOW)).toBe('14 minutes left');
  });

  it('says it is ending once the time is up', () => {
    expect(timeLeft(t, later(0), NOW)).toBe('Ending now');
    expect(timeLeft(t, later(-5), NOW)).toBe('Ending now');
  });
});
