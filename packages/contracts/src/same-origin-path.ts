// No imports, on purpose -- like `launchable-url.ts`. The console bundles
// this file directly.

const BASE = 'http://same-origin.invalid';

/**
 * A return target as a path on this origin, normalised, or null.
 *
 * Prefix checks are not enough. Browsers strip tabs and newlines from a URL
 * before parsing it, so `/\t/evil.example` passes "starts with one slash" and
 * then navigates to `//evil.example`. This refuses control characters and
 * backslashes outright, resolves what is left against a fixed origin, and
 * keeps it only if the origin did not change. The result is rebuilt from the
 * parsed parts, so what is returned is what was checked.
 */
export function sameOriginPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value, BASE);
  } catch {
    return null;
  }
  if (parsed.origin !== BASE || parsed.username !== '' || parsed.password !== '') return null;
  // Dot segments are resolved after the origin check: `/.//evil.example` and
  // `/a/..//evil.example` parse on this origin with the pathname
  // `//evil.example`, which a browser reads as another host.
  if (parsed.pathname.startsWith('//')) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}
