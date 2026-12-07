import { lazy, Suspense, type ReactElement } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useSession } from './session/SessionProvider.js';
import { useT } from './i18n/LocaleProvider.js';
import { Login } from './pages/Login.js';
import { Portal } from './pages/Portal.js';
import { Elevate } from './pages/Elevate.js';
import { MfaChallenge } from './pages/MfaChallenge.js';
import { EnrolFactor } from './pages/EnrolFactor.js';
import { Security } from './pages/Security.js';
import { SshCertificates } from './pages/SshCertificates.js';
import { Device } from './pages/Device.js';
import { ForgotPassword } from './pages/ForgotPassword.js';
import { RenewPassword } from './pages/RenewPassword.js';
import { ResetPassword } from './pages/ResetPassword.js';
import { CredentialPickup } from './pages/CredentialPickup.js';
import { BreakGlass } from './pages/BreakGlass.js';
import { Setup } from './pages/Setup.js';
import { CatalogPage } from './pages/automate/CatalogPage.js';
import { RequestFormPage } from './pages/automate/RequestFormPage.js';
import { MyRequestsPage } from './pages/automate/MyRequestsPage.js';
import { RequestDetailPage } from './pages/automate/RequestDetailPage.js';
import { MyAccessPage } from './pages/automate/MyAccessPage.js';
import { MyApprovalsPage } from './pages/automate/MyApprovalsPage.js';
import { ManagedResourcesPage } from './pages/automate/ManagedResourcesPage.js';
import { TasksPage } from './pages/TasksPage.js';
import { MyReviewsPage } from './pages/govern/MyReviewsPage.js';

/**
 * The console is a separate chunk behind a guard, so a portal-only session
 * never downloads it. The guard is not a security control - every /api/admin
 * request is checked server-side regardless of what the router allows.
 */
const AdminApp = lazy(() =>
  import('./pages/admin/AdminApp.js').then((m) => ({ default: m.AdminApp })),
);

export function RequireSession({
  scope,
  children,
}: {
  scope: 'portal' | 'admin';
  children: ReactElement;
}) {
  const { session, loading } = useSession();
  const location = useLocation();

  if (loading) return <BootScreen />;
  // In the URL, as `next`, because that is what the sign-in page reads: a
  // deep link from a ticket or an email, and a session that expired on a
  // console page, both return to where they were after signing in. It also
  // survives the second-factor and password-renewal steps, which carry
  // `next` and drop router state.
  if (!session) return <Navigate to={signInPath(location.pathname + location.search)} replace />;
  if (scope === 'admin' && session.scope !== 'admin') {
    // Carry where they were headed, so elevating from a deep link returns
    // them there rather than dumping them on the console's first page.
    return <Navigate to="/elevate" replace state={{ from: location }} />;
  }
  return children;
}

/** `/login`, carrying `path` as `next` unless it is the portal itself. */
export function signInPath(path: string): string {
  return path === '/' || path === '' ? '/login' : `/login?next=${encodeURIComponent(path)}`;
}

/** Shown only while the session probe is in flight, so it stays quiet. */
function BootScreen() {
  const t = useT();
  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg">
      <span className="sr-only">{t('common.loading')}</span>
      <div className="skeleton h-2 w-32 rounded-full" />
    </div>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route
        path="/"
        element={
          <RequireSession scope="portal">
            <Portal />
          </RequireSession>
        }
      />
      <Route
        path="/elevate"
        element={
          <RequireSession scope="portal">
            <Elevate />
          </RequireSession>
        }
      />
      <Route path="/mfa" element={<MfaChallenge />} />
      {/*
        Outside RequireSession on purpose. A user reaching /enrol has passed
        primary authentication and holds no session — that is the whole point
        of the screen.
      */}
      <Route path="/enrol" element={<EnrolFactor />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      {/*
        Outside RequireSession for the same reason /enrol is: a user here has
        had their password accepted and holds an attempt token, but has no
        session yet — that is the whole point of the screen.
      */}
      <Route path="/renew-password" element={<RenewPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      {/*
        Outside RequireSession: whoever holds a new account's one-time
        sign-in link has no session yet -- the link is how they get one.
      */}
      <Route path="/credential/:token" element={<CredentialPickup />} />
      {/*
        Outside RequireSession: emergency access is requested precisely when
        nobody can sign in to the console. It grants nothing by itself.
      */}
      <Route path="/break-glass" element={<BreakGlass />} />
      {/*
        Outside RequireSession: first-run setup runs before any tenant or
        account exists. The token in its link is the only credential.
      */}
      <Route path="/setup" element={<Setup />} />
      {/* The device sign-in page (OIDC device authorization grant). Behind a
          portal session: the code is approved as whoever is signed in. */}
      <Route
        path="/device"
        element={
          <RequireSession scope="portal">
            <Device />
          </RequireSession>
        }
      />
      <Route
        path="/security"
        element={
          <RequireSession scope="portal">
            <Security />
          </RequireSession>
        }
      />
      <Route
        path="/ssh"
        element={
          <RequireSession scope="portal">
            <SshCertificates />
          </RequireSession>
        }
      />
      <Route
        path="/catalog"
        element={
          <RequireSession scope="portal">
            <CatalogPage />
          </RequireSession>
        }
      />
      <Route
        path="/catalog/:id"
        element={
          <RequireSession scope="portal">
            <RequestFormPage />
          </RequireSession>
        }
      />
      <Route
        path="/requests"
        element={
          <RequireSession scope="portal">
            <MyRequestsPage />
          </RequireSession>
        }
      />
      <Route
        path="/requests/:id"
        element={
          <RequireSession scope="portal">
            <RequestDetailPage />
          </RequireSession>
        }
      />
      <Route
        path="/access"
        element={
          <RequireSession scope="portal">
            <MyAccessPage />
          </RequireSession>
        }
      />
      <Route
        path="/approvals"
        element={
          <RequireSession scope="portal">
            <MyApprovalsPage />
          </RequireSession>
        }
      />
      <Route
        path="/managed"
        element={
          <RequireSession scope="portal">
            <ManagedResourcesPage />
          </RequireSession>
        }
      />
      {/* A PORTAL route, inside `scope="portal"`. A delegated task is run by
          somebody who holds no administrative permission — putting it behind
          the console would put it behind the thing it exists to avoid. */}
      <Route
        path="/tasks"
        element={
          <RequireSession scope="portal">
            <TasksPage />
          </RequireSession>
        }
      />
      {/* The reviewer surface is the PORTAL, inside the same `scope="portal"`
          tree as the catalog and the approvals queue. No console, no admin
          scope, no step-up MFA: reviewing is something managers do twice a year
          from a link in an email. */}
      <Route
        path="/govern/reviews"
        element={
          <RequireSession scope="portal">
            <MyReviewsPage />
          </RequireSession>
        }
      />
      <Route
        path="/admin/*"
        element={
          <RequireSession scope="admin">
            <Suspense fallback={<BootScreen />}>
              <AdminApp />
            </Suspense>
          </RequireSession>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
