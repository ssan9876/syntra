import { beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsSignInTarget } from './windows-sign-in.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }) as never;

beforeEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('windowsSignInTarget', () => {
  it('tries once per tab when the API says this browser should be asked', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ available: true }));
    expect(await windowsSignInTarget('?next=%2Fapps', '/apps')).toBe('/api/auth/kerberos/start?next=%2Fapps');
    expect(await windowsSignInTarget('?next=%2Fapps', '/apps')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stays on the page when the API says no or fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ available: false }));
    expect(await windowsSignInTarget('', '/')).toBeNull();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({}, 500));
    expect(await windowsSignInTarget('', '/')).toBeNull();
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'));
    expect(await windowsSignInTarget('', '/')).toBeNull();
  });

  it('does not ask after a fallback or for a step-up', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ available: true }));
    expect(await windowsSignInTarget('?next=%2F&windows=0', '/')).toBeNull();
    expect(await windowsSignInTarget('?step_up=1', '/')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
