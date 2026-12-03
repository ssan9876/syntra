import { createFormat, createTranslate, type Format, type Translate } from '@syntra/ui';
import { en, type MessageKey } from './base/en.js';

/**
 * The active language's number and date formats, and its base catalog, for
 * code that cannot call `useLocale()`: a module-level helper, a plain `.ts`
 * module such as `session/api.ts`.
 *
 * Set by `LocaleProvider`. A component that does not read the locale context
 * picks up a language change at its next render; components that can should
 * prefer `useLocale().format` and `useT()`.
 */
let active: Format = createFormat('en');
let activeT: Translate<MessageKey> = createTranslate<MessageKey>('en', (key) => en[key as MessageKey]);

export function formatNow(): Format {
  return active;
}

/** The base catalog in the active language. A string built with it stays in that language. */
export function translateNow(): Translate<MessageKey> {
  return activeT;
}

export function setActiveFormat(format: Format): void {
  active = format;
}

export function setActiveTranslate(t: Translate<MessageKey>): void {
  activeT = t;
}
