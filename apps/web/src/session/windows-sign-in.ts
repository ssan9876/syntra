/**
 * Windows sign-in (Kerberos) from the sign-in page: one automatic attempt.
 *
 * The page asks the API whether this browser should be asked for a ticket at
 * all (the tenant has it on and a sign-in rule names this network). If so it
 * leaves for `/api/auth/kerberos/start` once. Every unsuccessful outcome comes
 * back to `/login?windows=0`, and the tab remembers that it tried, so the page
 * never loops and never asks again after signing out.
 */

const TRIED_KEY = 'syntra.windows-sign-in.tried';

function triedInThisTab(): boolean {
  try {
    return window.sessionStorage.getItem(TRIED_KEY) !== null;
  } catch {
    // No storage, no way to remember: do not try at all.
    return true;
  }
}

function markTried(): void {
  try {
    window.sessionStorage.setItem(TRIED_KEY, '1');
  } catch {
    // Unreachable after triedInThisTab() returned false.
  }
}

/**
 * The URL to leave for, or null to stay on the sign-in page.
 *
 * `search` is the sign-in page's query. `?windows=0` is what every fallback
 * from the server carries; a step-up needs a second factor anyway.
 */
export async function windowsSignInTarget(search: string, returnTo: string): Promise<string | null> {
  const params = new URLSearchParams(search);
  if (params.get('windows') === '0' || params.get('step_up') === '1') return null;
  if (triedInThisTab()) return null;
  try {
    const response = await fetch('/api/auth/kerberos/available', {
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { available?: unknown };
    if (body.available !== true) return null;
  } catch {
    return null;
  }
  markTried();
  return `/api/auth/kerberos/start?next=${encodeURIComponent(returnTo)}`;
}
