import { describe, expect, it } from 'vitest';
import { localDay } from './local-day.js';

describe('localDay', () => {
  it('is the reader’s own calendar day, late in the evening too', () => {
    // 23:30 local is already tomorrow in UTC anywhere west of Greenwich; the
    // onboarding form used to default its start date to that UTC day.
    expect(localDay(new Date(2026, 2, 1, 23, 30))).toBe('2026-03-01');
    expect(localDay(new Date(2026, 2, 1, 0, 15))).toBe('2026-03-01');
  });

  it('adds days across a month end', () => {
    expect(localDay(new Date(2026, 1, 28, 12), 1)).toBe('2026-03-01');
  });
});
