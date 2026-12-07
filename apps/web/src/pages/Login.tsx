import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Alert, Button, Field } from '@syntra/ui';
import { isRateLimited } from '../session/api.js';
import { useSession } from '../session/SessionProvider.js';
import { Wordmark } from '../components/Wordmark.js';
import { useBrand } from '../branding/BrandProvider.js';
import { SupportLink, supportLinkProps } from '../branding/SupportLink.js';
import {
  isServerPath,
  routeFor,
  safeReturnTo,
  storeChallenge,
} from '../mfa/challenge-store.js';
import { leaveTo } from '../mfa/leave.js';
import { windowsSignInTarget } from '../session/windows-sign-in.js';
import { LanguagePicker, useT } from '../i18n/LocaleProvider.js';

export function Login() {
  const t = useT();
  const brand = useBrand();
  const { login } = useSession();
  const navigate = useNavigate();

  /**
   * Where to go once this succeeds.
   *
   * `/login?next=/saml/continue?handle=...` is how every protocol route sends
   * an unauthenticated browser here, and until now nothing read it: the user
   * signed in, landed on the portal, and the service provider's sign-in was
   * abandoned with nothing on screen to say so. Run through `safeReturnTo`,
   * because this value came off a URL somebody else may have composed.
   */
  const { search } = useLocation();
  const returnTo = safeReturnTo(new URLSearchParams(search).get('next'));
  // `?step_up=1`: sign in again with a second factor, before something like
  // making an app password.
  const stepUp = new URLSearchParams(search).get('step_up') === '1';

  const [loginName, setLoginName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Leaving for Windows sign-in. The form stays usable: a browser that
  // cannot answer comes straight back here.
  const [windows, setWindows] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void windowsSignInTarget(search, returnTo).then((target) => {
      if (cancelled || !target) return;
      setWindows(true);
      leaveTo(target);
    });
    return () => {
      cancelled = true;
    };
    // Once per arrival on the page, with the query it arrived with.
  }, [search, returnTo]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);

    try {
      const outcome = await login(loginName, password, stepUp);
      if (outcome.status === 'authenticated') {
        if (isServerPath(returnTo)) {
          leaveTo(returnTo);
          return;
        }
        navigate(returnTo, { replace: true });
        return;
      }

      const kind =
        outcome.status === 'enrol'
          ? 'enrol'
          : outcome.status === 'renew'
            ? 'renew'
            : 'verify';
      storeChallenge({
        kind,
        attemptToken: outcome.attemptToken,
        expiresAt: outcome.expiresAt,
        // A renewal offers no choice of factor, so it carries none.
        factors:
          outcome.status === 'enrol'
            ? outcome.enrollableFactors
            : outcome.status === 'renew'
              ? []
              : outcome.acceptableFactors,
        // Where the sign-in was headed. A SAML service provider or an OIDC
        // relying party sends an unauthenticated browser to `/login?next=...`
        // and expects it back; without carrying that through the step-up, a
        // user asked for a second factor lands on the portal and the
        // application that sent them there never hears anything more.
        returnTo,
      });
      navigate(routeFor(kind), { replace: true });
    } catch (cause) {
      // The API answers a wrong password, an unknown login and a disabled
      // account identically. Inventing a distinction here would undo that.
      if (isRateLimited(cause)) {
        setError(t('common.rate_limited'));
      } else {
        setError(t('login.failed'));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-surface px-6 py-12">
      <div className="w-full max-w-sm">
        <Wordmark className="mb-8" />

        <div className="rounded-panel border border-border-subtle bg-bg p-6">
          <h1 className="text-lg font-semibold text-ink">{t('login.title')}</h1>
          {stepUp && <p className="mt-2 text-sm text-muted">{t('login.step_up')}</p>}
          {windows && (
            <p className="mt-2 text-sm text-muted" role="status">
              {t('login.windows')}
            </p>
          )}

          <form onSubmit={onSubmit} noValidate className="mt-6 space-y-4">
            <Field
              label={t('login.login')}
              value={loginName}
              onChange={setLoginName}
              autoComplete="username"
              autoFocus
              required
              invalid={Boolean(error)}
            />
            <Field
              label={t('login.password')}
              type="password"
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
              required
              invalid={Boolean(error)}
            />

            {error && (
              <Alert tone="danger">
                <span>{error}</span>
              </Alert>
            )}

            <Button
              type="submit"
              variant="primary"
              loading={busy}
              className="w-full"
            >
              {t('login.submit')}
            </Button>
          </form>
        </div>

        <p className="mt-6 text-center text-sm text-muted">
          <Link to="/forgot-password" className="link">
            {t('login.forgot')}
          </Link>
        </p>

        {/* The tenant's own help desk when it has named one — a place to go
            beats "contact your IT administrator" for somebody who, at this
            exact moment, cannot reach anything that would tell them who that
            is. The generic line stays for a tenant that has not. */}
        <p className="mt-2 text-center text-sm text-muted">
          {supportLinkProps(brand.supportUrl) ? (
            <>
              {t('login.trouble')} <SupportLink />
            </>
          ) : (
            t('login.help')
          )}
        </p>

        <p className="mt-4 text-center">
          <LanguagePicker />
        </p>
      </div>
    </main>
  );
}
