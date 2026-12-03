/**
 * A calendar day in the reader's own time zone, as `YYYY-MM-DD`: the value a
 * `<input type="date">` holds.
 *
 * Not `toISOString().slice(0, 10)`, which is the UTC day: in the evening in
 * the Americas that is already tomorrow.
 */
export function localDay(date: Date, addDays = 0): string {
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate() + addDays);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}
