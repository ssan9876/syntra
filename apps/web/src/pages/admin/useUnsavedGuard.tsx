import { useCallback, useContext, useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { UNSAFE_DataRouterContext, useBlocker, type BlockerFunction } from 'react-router-dom';
import { Button, Dialog } from '@syntra/ui';
import { useConsoleT } from '../../i18n/console/index.js';

export interface UnsavedGuard {
  /** Render it anywhere on the page: the question asked before a link leaves. */
  prompt: ReactNode;
  /**
   * Lets the next navigation through unasked. Call it right before a
   * navigation the page makes on purpose, such as moving to a record it has
   * just created: `dirty` has not caught up with the save yet at that point.
   */
  allowNextNavigation(): void;
}

/**
 * Asks before unsaved edits are lost: the browser's own prompt on a reload or
 * a closed tab, and a dialog when a link in the console would leave the page.
 *
 * The in-app half needs the data router `main.tsx` creates. A page rendered
 * in a test's `MemoryRouter` keeps the browser half only.
 */
export function useUnsavedGuard(dirty: boolean): UnsavedGuard {
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const bypass = useRef(false);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Chrome before 119 needs the legacy field set as well.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const dataRouter = useContext(UNSAFE_DataRouterContext) !== null;
  const allowNextNavigation = useCallback(() => {
    bypass.current = true;
  }, []);

  return {
    prompt: dataRouter ? <LeavePrompt dirty={dirtyRef} bypass={bypass} /> : null,
    allowNextNavigation,
  };
}

function LeavePrompt({
  dirty,
  bypass,
}: {
  dirty: RefObject<boolean>;
  bypass: RefObject<boolean>;
}) {
  const t = useConsoleT();
  const shouldBlock = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) => {
      if (bypass.current) {
        bypass.current = false;
        return false;
      }
      // A different page. A change of `?tab=` or a hash stays on this one.
      return dirty.current && currentLocation.pathname !== nextLocation.pathname;
    },
    [dirty, bypass],
  );
  const blocker = useBlocker(shouldBlock);
  const blocked = blocker.state === 'blocked';

  return (
    <Dialog
      open={blocked}
      onClose={() => blocker.reset?.()}
      title={t('console.unsaved.title')}
      actions={
        <>
          <Button variant="secondary" onClick={() => blocker.reset?.()}>
            {t('console.unsaved.stay')}
          </Button>
          <Button variant="danger" onClick={() => blocker.proceed?.()}>
            {t('console.unsaved.leave')}
          </Button>
        </>
      }
    >
      <p>{t('console.unsaved.body')}</p>
    </Dialog>
  );
}
