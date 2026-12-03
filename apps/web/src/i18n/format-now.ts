import { createFormat, type Format } from '@syntra/ui';

/**
 * The active language's number and date formats, for code that cannot call
 * `useLocale()`: a module-level helper, a plain `.ts` module.
 *
 * Set by `LocaleProvider`. A component that does not read the locale context
 * picks up a language change at its next render; components that can should
 * prefer `useLocale().format`.
 */
let active: Format = createFormat('en');

export function formatNow(): Format {
  return active;
}

export function setActiveFormat(format: Format): void {
  active = format;
}
