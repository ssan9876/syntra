import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@syntra/ui';
import { useSession } from '../session/SessionProvider.js';
import { leaveTo } from '../mfa/leave.js';
import { PortalNav } from './PortalNav.js';
import { Wordmark } from './Wordmark.js';
import { LanguagePicker, useT } from '../i18n/LocaleProvider.js';

/**
 * The chrome shared by the portal and the console: identity, then exit.
 *
 * Two shapes, one header. The PORTAL is a page — a few tiles, read for four
 * seconds a day — and stays centred and narrow. The CONSOLE is a workspace,
 * and is centred as ONE SLAB: the rail and the content share a single capped,
 * centred container at `--shell-max`.
 *
 * That last part reverses an earlier decision, and the reason it does is worth
 * keeping. The console used to anchor its rail to the viewport edge, because
 * an attempt at centring had left "the navigation floating in from nowhere
 * with dead space either side of it". That diagnosis was right, but it was a
 * diagnosis of centring the CONTENT INSIDE the space left over by a rail that
 * stayed pinned — which does open a gap between the two, and the gap grows
 * with the monitor.
 *
 * Centring the pair together has no such failure mode: the rail is glued to
 * the content by the same container, so the distance between them is fixed
 * and the leftover width lands outside both. On a 34" ultrawide the old
 * layout put the navigation against the left bezel and the table most of a
 * metre away from it, and reading a row meant turning your head. That is the
 * complaint this answers.
 */
export function AppShell({
  children,
  sidebar,
  tools,
}: {
  children: ReactNode;
  /** Present for the console. Absent for the portal, which is a page. */
  sidebar?: ReactNode;
  /** Controls of the surface's own, first in the header's right-hand side. */
  tools?: ReactNode;
}) {
  const { session, logout } = useSession();
  const t = useT();
  const navigate = useNavigate();

  async function onSignOut() {
    let next: string | null = null;
    try {
      next = await logout();
    } catch (cause) {
      // The session is cleared either way; a failed logout call is not a
      // reason to keep the reader on the page.
      console.warn('Sign-out request failed', cause);
    }
    // SAML applications that sign out through the browser: a full page load,
    // because the server sends the browser on to each of them in turn.
    if (next) {
      leaveTo(next);
      return;
    }
    navigate('/login', { replace: true });
  }

  return (
    <div className="flex min-h-dvh flex-col bg-bg">
      {/* First in the tab order, visible only while focused (WCAG 2.4.1). */}
      <a
        href="#main"
        onClick={(event) => {
          // Moves focus as well as scroll; a hash link alone leaves focus in
          // the header in some browsers.
          event.preventDefault();
          document.getElementById('main')?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-2 focus:z-[var(--z-toast)] focus:rounded-control focus:bg-bg focus:px-3 focus:py-2 focus:font-medium focus:text-ink focus:shadow-overlay"
      >
        {t('shell.skip_to_content')}
      </a>
      <header className="sticky top-0 z-[var(--z-sticky)] border-b border-border-subtle bg-bg/95 backdrop-blur-sm">
        {/* Full-bleed for the console so the header rule meets the rail, and
            the rail meets the edge. The portal keeps its container. */}
        {/* The header rule still spans the viewport — it is the edge of the
            chrome — but its CONTENTS align to the same slab as the rail
            below, so the wordmark and the first navigation group share a left
            edge. Two different caps here is what makes a header look
            misprinted against its own sidebar. */}
        <div
          className={[
            // `min-h` and wrap rather than a fixed height: at phone widths the
            // three header actions do not fit beside the wordmark, and a row
            // that cannot wrap pushes the whole page sideways instead.
            'flex min-h-14 w-full flex-wrap items-center justify-between gap-x-2 gap-y-1 px-4 py-1 sm:gap-x-4 sm:px-6',
            'mx-auto',
            sidebar ? 'max-w-[var(--shell-max)]' : 'max-w-7xl',
          ].join(' ')}
        >
          <Link to="/" className="rounded-sm">
            <Wordmark />
          </Link>

          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
            {tools}
            {session?.mayElevate && (
              <Link
                to={session.scope === 'admin' ? '/admin' : '/elevate'}
                className="rounded-control px-2 py-1.5 text-sm font-medium text-muted sm:px-2.5 transition-colors duration-150 ease-out-quart hover:bg-surface-2 hover:text-ink"
              >
                {t('shell.administration')}
              </Link>
            )}
            <Link
              to="/security"
              className="rounded-control px-2 py-1.5 text-sm font-medium text-muted sm:px-2.5 transition-colors duration-150 ease-out-quart hover:bg-surface-2 hover:text-ink"
            >
              {t('shell.security')}
            </Link>
            {/* A rule, not a gap. Who you are is a different kind of thing
                from where you can go, and the separation says so without a
                label. */}
            <span
              aria-hidden="true"
              className="mx-2 hidden h-5 w-px bg-border-subtle sm:block"
            />
            <span className="hidden text-sm text-muted sm:inline">
              {session?.displayName}
            </span>
            {/* In the header rather than buried in a settings page: the
                reader who needs it is, by definition, the one who cannot read
                the settings page's name. */}
            {/* Signed in, it shows at every width: it is how a reader who
                cannot read the current language gets out of it. Signed out,
                the sign-in screens carry their own. */}
            {session ? <LanguagePicker /> : <LanguagePicker className="hidden sm:inline-flex" />}
            <Button size="sm" variant="ghost" onClick={onSignOut}>
              {t('portal.sign_out')}
            </Button>
          </div>
        </div>
      </header>

      {sidebar ? (
        <div className="mx-auto flex w-full max-w-[var(--shell-max)] flex-1 items-stretch max-lg:flex-col">
          {sidebar}
          <main
            id="main"
            tabIndex={-1}
            className="min-w-0 flex-1 px-4 py-5 outline-none sm:px-6 sm:py-7 lg:px-8"
          >
            {children}
          </main>
        </div>
      ) : (
        <>
          {/* Only for a signed-in reader. The login, enrolment and reset
              screens use this shell too, and offering "My requests" to
              somebody who has not authenticated is an invitation to a
              redirect. */}
          {session && <PortalNav />}
          <main id="main" tabIndex={-1} className="flex-1 outline-none">
            {children}
          </main>
        </>
      )}
    </div>
  );
}
