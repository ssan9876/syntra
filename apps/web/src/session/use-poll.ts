import { useEffect, useRef, type DependencyList } from 'react';
import { BACKGROUND_REQUEST_HEADER } from '@syntra/contracts/src/http.js';

/** The headers that mark a request as the console's own, not a person's. */
export const BACKGROUND_HEADERS: Readonly<Record<string, string>> = {
  [BACKGROUND_REQUEST_HEADER]: '1',
};

export interface PollOptions {
  /** Run as soon as the poll starts, not one interval later. Default true. */
  immediate?: boolean;
}

/**
 * Runs `tick` now and every `intervalMs`, for as long as the component is
 * mounted, `enabled` is true and the tab is visible.
 *
 * - While the document is hidden nothing is sent. When it is shown again,
 *   `tick` runs at once and the interval restarts.
 * - `tick` receives the `RequestInit` to pass to `api()`. It marks the request
 *   as background, so the API does not count it as session activity. It
 *   carries no abort signal: a request cut off when the poll stops would land
 *   in the caller's error path and show a failure nothing caused.
 * - A tick that returns a promise is not run again until it settles, so a
 *   slow server is not sent overlapping requests.
 * - `deps` restart the poll, like an effect's dependency list. `tick` itself
 *   is read fresh on every run and need not be stable.
 */
export function usePoll(
  tick: (init: RequestInit) => unknown,
  intervalMs: number,
  deps: DependencyList = [],
  enabled = true,
  options: PollOptions = {},
): void {
  const latest = useRef(tick);
  latest.current = tick;
  const immediate = options.immediate ?? true;

  useEffect(() => {
    if (!enabled) return;
    const init: RequestInit = { headers: { ...BACKGROUND_HEADERS } };
    let timer: ReturnType<typeof setInterval> | null = null;
    let inFlight = false;

    const run = () => {
      if (inFlight) return;
      try {
        const result = latest.current(init);
        if (result instanceof Promise) {
          inFlight = true;
          void result.catch(() => undefined).finally(() => {
            inFlight = false;
          });
        }
      } catch {
        // A poll that throws is a poll that missed once.
      }
    };
    const start = () => {
      if (timer === null) timer = setInterval(run, intervalMs);
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else if (timer === null) {
        run();
        start();
      }
    };

    if (!document.hidden) {
      if (immediate) run();
      start();
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps are the caller's
  }, [enabled, intervalMs, immediate, ...deps]);
}
