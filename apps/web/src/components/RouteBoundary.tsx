import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { ErrorBoundary } from '@syntra/ui';
import { isChunkLoadError, reloadOnce } from '../chunk-reload.js';

/**
 * An error boundary that clears on navigation, so a link out of a broken page
 * works, and that reloads once when the failure was a chunk from an earlier
 * deploy.
 */
export function RouteBoundary({
  children,
  layout = 'section',
}: {
  children: ReactNode;
  layout?: 'page' | 'section';
}) {
  const location = useLocation();
  return (
    <ErrorBoundary
      resetKey={location.key}
      layout={layout}
      onError={(error) => {
        if (isChunkLoadError(error)) reloadOnce();
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
