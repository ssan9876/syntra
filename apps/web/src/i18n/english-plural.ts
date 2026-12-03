import { pluralCategory } from '@syntra/ui';
import { formatNow } from './format-now.js';

/**
 * Counted nouns on pages still written in English.
 *
 * A page on the catalogs uses `t.plural`. A page not yet converted still says
 * "1 action" and "2 actions", and used to decide that with `n === 1` at forty
 * call sites. These ask `Intl.PluralRules` for English, the same call
 * `t.plural` makes, so converting a page later swaps one call for another.
 */
export function plural(count: number, one: string, other: string): string {
  return pluralCategory('en', count) === 'one' ? one : other;
}

/** `3 actions`: the count in the reader's number format, then the noun. */
export function counted(count: number, one: string, other: string): string {
  return `${formatNow().number(count)} ${plural(count, one, other)}`;
}
