import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider, createBrowserRouter } from 'react-router-dom';
import { SessionProvider } from './session/SessionProvider.js';
import { BrandProvider } from './branding/BrandProvider.js';
import { LocaleProvider } from './i18n/LocaleProvider.js';
import { ToastProvider } from '@syntra/ui';
import { AppRoutes } from './routes.js';
import { installChunkReload } from './chunk-reload.js';
import { RouteBoundary } from './components/RouteBoundary.js';
import './index.css';

installChunkReload();

function Root() {
  return (
    // Outside the session provider: the sign-in page is unauthenticated and
    // is the first screen a brand has to reach.
    <BrandProvider>
      <LocaleProvider>
        <SessionProvider>
          {/* Inside the session, outside the routes: a confirmation raised
              just before a navigation has to survive the page it was
              raised on. */}
          <ToastProvider>
            <RouteBoundary layout="page">
              <AppRoutes />
            </RouteBoundary>
          </ToastProvider>
        </SessionProvider>
      </LocaleProvider>
    </BrandProvider>
  );
}

/**
 * A data router with one catch-all route; the routing table itself is still
 * `<Routes>` in routes.tsx and AdminApp.tsx. The data router is what makes
 * `useBlocker` available, which the editors use to ask before a link drops
 * unsaved changes.
 */
const router = createBrowserRouter([{ path: '*', element: <Root /> }]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
