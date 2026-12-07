import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { SessionResponse } from '@syntra/contracts';
import { api, onSessionExpired } from './api.js';

export type FactorKind = 'totp' | 'webauthn';

/**
 * What can be *presented* at a challenge, as against what can be enrolled.
 *
 * A recovery code is a way past a `require_mfa` rule and never past a rule
 * naming a kind, so the server includes it in `acceptableFactors` only when it
 * would take one — which is what the challenge screen keys its offer off.
 */
export type PresentableFactor = FactorKind | 'recovery_code';

/**
 * What /api/auth/login and /api/auth/elevate can both answer. Two of the three
 * are not a session: the password was right and the policy wants a second
 * factor first, either one the user already holds or one they must enrol.
 * Returning the whole outcome rather than assigning it into the session is
 * what lets the caller tell the difference.
 *
 * Elevation reaches these two arms far more readily than sign-in does. It
 * always re-authenticates from scratch, with no factor carried over, so a
 * tenant holding any require_mfa rule answers `challenge` on every elevation —
 * including for a user who satisfied that same rule at sign-in minutes
 * earlier.
 */
export type AuthOutcome =
  | ({ status: 'authenticated' } & SessionResponse)
  | {
      /** Present a factor you already hold. */
      status: 'challenge';
      attemptToken: string;
      expiresAt: string;
      acceptableFactors: PresentableFactor[];
    }
  | {
      /** Enrol a factor of the required kind. Still no session. */
      status: 'enrol';
      attemptToken: string;
      expiresAt: string;
      enrollableFactors: FactorKind[];
    }
  | {
      /**
       * The password aged past the tenant's limit. Still no session: the token
       * buys a password change and nothing else.
       */
      status: 'renew';
      attemptToken: string;
      expiresAt: string;
    };

interface SessionContextValue {
  session: SessionResponse | null;
  loading: boolean;
  /** `stepUp` asks for a second factor whatever the policy says. */
  login(login: string, password: string, stepUp?: boolean): Promise<AuthOutcome>;
  elevate(password: string): Promise<AuthOutcome>;
  /** Resolves to the SAML sign-out page to send the browser to, or null. */
  logout(): Promise<string | null>;
  refresh(): Promise<void>;
  can(permission: string): boolean;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    api<SessionResponse>('/api/auth/session')
      .then((value) => {
        if (!cancelled) setSession(value);
      })
      .catch(() => {
        if (!cancelled) setSession(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    // The session dying mid-request clears it here; `RequireSession` in
    // routes.tsx does the navigating, because that is where "an
    // unauthenticated browser goes to /login, carrying where it was headed"
    // is already decided.
    return onSessionExpired(() => setSession(null));
  }, []);

  const login = useCallback(
    async (loginName: string, password: string, stepUp = false): Promise<AuthOutcome> => {
      const result = await api<AuthOutcome>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ login: loginName, password, ...(stepUp ? { stepUp: true } : {}) }),
      });
      if (result.status === 'authenticated') setSession(result);
      return result;
    },
    [],
  );

  const elevate = useCallback(async (password: string): Promise<AuthOutcome> => {
    const result = await api<AuthOutcome>('/api/auth/elevate', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    // Only the authenticated arm carries a session, and only it comes with a
    // cookie. Storing either of the other two would leave `scope`,
    // `permissions` and `mayElevate` undefined — the guard would bounce the
    // user straight back out of the console, and the portal identity would
    // disappear from the header until the page was reloaded.
    if (result.status === 'authenticated') setSession(result);
    return result;
  }, []);

  // Signed out here whatever the server answers. After the session has
  // expired, `/api/auth/logout` fails, and the reader still asked to leave.
  //
  // Returns where the browser goes next when SAML applications still need it
  // to carry their logout (`/saml/logout/<id>`), else null. Only that path is
  // accepted: anything else in the answer is ignored.
  const logout = useCallback(async (): Promise<string | null> => {
    try {
      const result = await api<{ ok: boolean; next?: string }>('/api/auth/logout', {
        method: 'POST',
      });
      const next = result?.next;
      return typeof next === 'string' && /^\/saml\/logout\/[0-9a-f-]{36}$/.test(next)
        ? next
        : null;
    } finally {
      setSession(null);
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      setSession(await api<SessionResponse>('/api/auth/session'));
    } catch {
      setSession(null);
    }
  }, []);

  /**
   * Presentation only. The server decides every request independently; this
   * exists to avoid showing a control that would be refused, never to grant
   * anything.
   */
  const can = useCallback(
    (permission: string) => session?.permissions.includes(permission) ?? false,
    [session],
  );

  const value = useMemo(
    () => ({ session, loading, login, elevate, logout, refresh, can }),
    [session, loading, login, elevate, logout, refresh, can],
  );

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside a SessionProvider');
  return value;
}

/**
 * `can`, for a component that only wants to decide whether to OFFER something.
 *
 * Tolerates there being no provider, where `useSession` throws — and answers
 * false when there is none. That direction is the safe one and it is the whole
 * reason this exists separately: a component wired up wrongly hides a control
 * rather than showing one it should not, and the server refuses the request
 * either way. `useSession` keeps throwing, because a component that wants to
 * sign somebody in outside a provider is broken and should say so loudly.
 */
export function useCan(): (permission: string) => boolean {
  const value = useContext(SessionContext);
  return value?.can ?? (() => false);
}

/**
 * The signed-in session where there is one, and null where there is no
 * provider. For a component that only wants to KEY something by who is
 * reading — a saved view, a pinned tile — and should keep working, unkeyed,
 * when rendered on its own.
 */
export function useOptionalSession(): SessionResponse | null {
  return useContext(SessionContext)?.session ?? null;
}
