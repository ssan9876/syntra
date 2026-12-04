import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api.js';
import { useT } from '../i18n/LocaleProvider.js';
import type { MessageKey } from '../i18n/catalog.js';
import { BACKGROUND_HEADERS } from './use-poll.js';

export interface Resource<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  /**
   * When `data` last arrived. A reload keeps the previous data on screen
   * while it runs, so a list can say how old its rows are instead of
   * dropping back to a skeleton every time somebody presses Refresh.
   */
  updatedAt: Date | null;
  reload(): void;
  /**
   * `reload()` for a poll: the request is marked as background, so it does
   * not count as session activity.
   */
  reloadInBackground(): void;
}

/**
 * Reads a resource and turns a failure into a sentence a person can act on.
 * A 403 is not an error state to apologise for - it is a fact about the
 * caller's permissions, and saying so is more useful than "something failed".
 *
 * THE SERVER'S OWN SENTENCE WINS. Where the API wrote a `detail`, it knows
 * something this hook cannot: the portal's 403 for an account with no linked
 * person says so in as many words — "this account is not linked to a person
 * record, so it cannot ask for anything or hold anything" — and flattening
 * that to "you do not have permission to view this" sends the reader to an
 * administrator to be given a permission that was never the problem. The
 * per-status sentences below are the floor for the refusals that carry no
 * detail, not a replacement for the ones that do.
 *
 * This is what every other caller in the console already does
 * (`cause.problem.detail ?? cause.problem.title`); this hook was the one
 * place that threw the detail away.
 *
 * A `null` path means there is nothing to read yet - the source editor on its
 * "new source" route has no id to fetch - and settles as loaded with no data
 * rather than as an error. Hooks cannot be called conditionally, so the
 * condition has to live here.
 *
 * DATA BELONGS TO THE PATH IT WAS READ FROM. A reload of the same path keeps
 * the rows on screen; a different path does not. React Router keeps a page
 * mounted when only its `:id` changes, and handing the previous record's data
 * to the next record's page let a form seed itself from unit A while the URL
 * said unit B, so Save renamed the wrong unit.
 */
/**
 * What a refusal says when the server did not say anything more specific, as
 * catalog keys resolved in the reader's language at render.
 */
const GENERIC: Record<number, MessageKey> = {
  // Rendered for the instant between the 401 arriving and the router moving
  // the browser to /login. "Something went wrong" was what an expired session
  // used to say, on every panel at once.
  401: 'common.session_ended',
  403: 'common.forbidden',
  404: 'common.not_found',
};

interface Loaded<T> {
  path: string;
  data: T;
  updatedAt: Date;
}

interface Failed {
  path: string;
  /** The server's own sentence, which wins when it wrote one. */
  detail: string | null;
  /** Otherwise the sentence for this status, or the generic one. */
  key: MessageKey;
}

/** The catalog key for a failed read that carries no detail of its own. */
export function failureKey(cause: unknown): MessageKey {
  return (cause instanceof ApiError && GENERIC[cause.problem.status]) || 'common.load_failed';
}

export function useApiResource<T>(path: string | null): Resource<T> {
  const t = useT();
  const [loaded, setLoaded] = useState<Loaded<T> | null>(null);
  const [failed, setFailed] = useState<Failed | null>(null);
  const [inFlight, setInFlight] = useState(path !== null);
  const [nonce, setNonce] = useState(0);
  const background = useRef(false);

  useEffect(() => {
    let cancelled = false;

    if (path === null) {
      setLoaded(null);
      setFailed(null);
      setInFlight(false);
      return;
    }

    setInFlight(true);
    setFailed(null);

    const request = background.current
      ? api<T>(path, { headers: { ...BACKGROUND_HEADERS } })
      : api<T>(path);
    background.current = false;
    request
      .then((value) => {
        if (cancelled) return;
        setLoaded({ path, data: value, updatedAt: new Date() });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // A 500 deliberately carries no detail — the server logs it and tells
        // the client nothing — so it falls through to the generic sentence
        // rather than reporting an empty one.
        setFailed({
          path,
          detail: cause instanceof ApiError ? (cause.problem.detail ?? null) : null,
          key: failureKey(cause),
        });
      })
      .finally(() => {
        if (!cancelled) setInFlight(false);
      });

    return () => {
      cancelled = true;
    };
  }, [path, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const reloadInBackground = useCallback(() => {
    background.current = true;
    setNonce((n) => n + 1);
  }, []);

  const current = loaded !== null && loaded.path === path ? loaded : null;
  const error = failed !== null && failed.path === path ? (failed.detail ?? t(failed.key)) : null;
  // Between a path change and the effect that fetches it there is one render
  // with nothing for the new path: that render is loading, not empty.
  const loading = path !== null && (inFlight || (current === null && error === null));

  return {
    data: current?.data ?? null,
    error,
    loading,
    updatedAt: current?.updatedAt ?? null,
    reload,
    reloadInBackground,
  };
}
