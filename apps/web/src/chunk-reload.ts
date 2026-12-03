/**
 * Recovery from a deploy that happened while a tab was open.
 *
 * Every build renames its chunks, and the server keeps only the current ones.
 * A tab loaded before the deploy still asks for the old names the first time
 * it opens a page it has not visited, and that import fails. One reload picks
 * up the new index.html and its chunk names.
 *
 * At most one reload per `WINDOW_MS`, recorded in sessionStorage: a chunk that
 * is missing from the NEW build as well would otherwise reload forever. The
 * second failure is left to the error boundary, which says so and offers the
 * button.
 */

const KEY = 'syntra.chunk-reload';
const WINDOW_MS = 30_000;

const CHUNK_ERROR =
  /dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Failed to load module script|ChunkLoadError/i;

export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return CHUNK_ERROR.test(message);
}

export interface ReloadDeps {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  reload?: () => void;
  now?: () => number;
}

function sessionStore(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/**
 * Reloads the page unless it was already reloaded for this reason in the last
 * `WINDOW_MS`. Returns whether it reloaded.
 */
export function reloadOnce({
  storage = sessionStore(),
  reload = () => window.location.reload(),
  now = Date.now,
}: ReloadDeps = {}): boolean {
  try {
    const last = Number(storage?.getItem(KEY) ?? 0);
    if (now() - last < WINDOW_MS) return false;
    storage?.setItem(KEY, String(now()));
  } catch {
    // Storage blocked: without a guard a reload could loop, so do not reload.
    return false;
  }
  reload();
  return true;
}

/**
 * Vite raises `vite:preloadError` when a lazy chunk or its CSS fails to load.
 * Cancelling it stops the import from rejecting, so only cancel when a reload
 * is actually on its way.
 */
export function installChunkReload(target: Window = window, deps: ReloadDeps = {}): () => void {
  const onPreloadError = (event: Event) => {
    if (reloadOnce(deps)) event.preventDefault();
  };
  target.addEventListener('vite:preloadError', onPreloadError);
  return () => target.removeEventListener('vite:preloadError', onPreloadError);
}
