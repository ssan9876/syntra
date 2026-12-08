import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, Panel, SkeletonRows, StateBadge, Status } from '@syntra/ui';
import { ApiError, api } from '../../session/api.js';
import { usePoll } from '../../session/use-poll.js';
import { PageHeader } from './PageHeader.js';
import { StepUpAlert, stepUpDetail } from './StepUpAlert.js';

interface Progress {
  step: string;
  detail: string;
  at: string | null;
  running: boolean;
}

interface Availability {
  current: string;
  updatable: boolean;
  reason: string | null;
  updateAvailable: boolean;
  latest: {
    version: string;
    released: string | null;
    notes: string;
    migrations: string[];
  } | null;
  progress: Progress | null;
  /** `manual`: a failed update is not put back by the updater. */
  rollback?: 'automatic' | 'manual';
}

type CheckStatus = 'pass' | 'info' | 'warn' | 'fail';

interface PreflightCheck {
  id: string;
  status: CheckStatus;
  title: string;
  detail: string;
  items?: string[];
  href?: string;
}

interface Preflight {
  target: string | null;
  ready: boolean;
  releases: { version: string; released: string | null; notes: string }[];
  checks: PreflightCheck[];
}

const CHECK_STATUS: Record<CheckStatus, { tone: 'active' | 'info' | 'warning' | 'danger'; glyph: 'check' | 'dot' | 'alert' | 'blocked'; label: string }> = {
  pass: { tone: 'active', glyph: 'check', label: 'Ready' },
  info: { tone: 'info', glyph: 'dot', label: 'Note' },
  warn: { tone: 'warning', glyph: 'alert', label: 'Check' },
  fail: { tone: 'danger', glyph: 'blocked', label: 'Blocked' },
};

/** Steps after which the updater is not coming back. */
const TERMINAL = new Set(['succeeded', 'rolled_back', 'failed']);

/** How the updater's step names read to somebody who did not write them. */
const STEP_TEXT: Record<string, string> = {
  downloading: 'Downloading the release',
  verifying: 'Checking it is intact',
  unpacking: 'Unpacking',
  installing: 'Installing dependencies',
  generating: 'Preparing the database client',
  'backing-up': 'Backing up the database',
  migrating: 'Applying database changes',
  switching: 'Restarting on the new version',
  checking: 'Checking the new version works',
  'rolling-back': 'Putting the previous version back',
  pruning: 'Tidying up',
  succeeded: 'Update complete',
  rolled_back: 'Rolled back',
  failed: 'Update failed',
};

/**
 * Updating the deployment.
 *
 * The page is written around one fact that most update screens get to ignore:
 * **it is updating the thing serving it.** Between the restart and the new
 * version becoming ready this page cannot reach the API at all, so a failed
 * poll here is the expected middle of a successful update rather than an
 * error. Anything that treated a dropped request as a failure would show a
 * red banner every single time.
 */
export function UpdatesPage() {
  const [data, setData] = useState<Availability | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /** True once the API has stopped answering — i.e. the restart has begun. */
  const [restarting, setRestarting] = useState(false);
  /**
   * True from the moment this page launched an update until it has seen the
   * updater stop. Not derived from `progress`: for the first few seconds there
   * IS no progress -- the status file is written by a detached unit that has
   * not started yet -- and a page that trusted the absence of one concluded
   * nothing was happening and stopped looking.
   */
  const [launched, setLaunched] = useState(false);
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [checking, setChecking] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);

  const load = useCallback(async (quiet = false, init?: RequestInit) => {
    try {
      // The QUIET path asks the cheap route. `/api/admin/update` re-queries
      // the forge every time; at one poll every three seconds that is a
      // GitHub round trip per tick, to re-learn a release list that cannot
      // have changed during an update. `/update/status` reads the status file
      // and nothing else.
      if (quiet) {
        const { progress } = await api<{ progress: Progress | null }>(
          '/api/admin/update/status',
          init,
        );
        setData((previous) => (previous ? { ...previous, progress } : previous));
        setRestarting(false);
        if (progress && TERMINAL.has(progress.step)) {
          setLaunched(false);
          // One full read, now that it is over: the running version has
          // changed and the availability with it.
          void load(false, init);
        }
        return;
      }

      const next = await api<Availability>('/api/admin/update', init);
      setData(next);
      setRestarting(false);
      setError(null);
      if (next.progress && TERMINAL.has(next.progress.step)) setLaunched(false);
    } catch (cause) {
      // While the service is restarting this WILL fail, and that is the
      // update working. Only a foreground load reports a problem.
      if (quiet) {
        setRestarting(true);
        return;
      }
      setError(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'Could not read update status.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll only while something is happening. A page that polls forever keeps a
  // request every three seconds against a system nobody is updating.
  //
  // `launched` is in the condition and it is load-bearing. The updater is a
  // detached systemd unit: for the first seconds after a 202 there is no
  // status file at all, and a condition built only on `running` read that
  // absence as "finished" and stopped -- leaving the page static, with the
  // button live, while the server restarted underneath it.
  const running = data?.progress?.running ?? false;
  usePoll((init) => load(true, init), 3000, [], running || restarting || launched, {
    immediate: false,
  });

  const offered = data?.updateAvailable ? (data.latest?.version ?? null) : null;

  const check = useCallback(async () => {
    setChecking(true);
    setPreflightError(null);
    try {
      setPreflight(await api<Preflight>('/api/admin/update/preflight'));
    } catch (cause) {
      setPreflightError(
        cause instanceof ApiError ? (cause.problem.detail ?? cause.problem.title) : 'Checks did not run.',
      );
    } finally {
      setChecking(false);
    }
  }, []);

  // Once per release offered: the checks are about that release.
  useEffect(() => {
    if (offered) void check();
  }, [offered, check]);

  async function start(version: string) {
    setBusy(true);
    setError(null);
    setStepUp(null);
    try {
      await api('/api/admin/update', {
        method: 'POST',
        body: JSON.stringify({ version }),
      });
      setConfirming(false);
      setLaunched(true);
      setRestarting(true);
      // Deliberately NOT loading here. That request succeeds -- the API is
      // still up, the restart has not happened yet -- and its success used to
      // clear `restarting` before the first tick, which with no status file
      // yet written cleared the interval for good. The first poll is three
      // seconds away and knows more than this one would.
    } catch (cause) {
      const detail = stepUpDetail(cause);
      if (detail) {
        setConfirming(false);
        setStepUp(detail);
        return;
      }
      setError(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'Update not started.',
      );
    } finally {
      setBusy(false);
    }
  }

  const latest = data?.latest ?? null;
  const progress = data?.progress ?? null;

  return (
    <>
      <PageHeader
        title="Updates"
      />

      {error && (
        <div className="mb-4">
          <Alert tone="danger">{error}</Alert>
        </div>
      )}

      {stepUp && (
        <div className="mb-4">
          <StepUpAlert detail={stepUp} />
        </div>
      )}

      {restarting && (
        <div className="mb-4">
          <Alert tone="warning" title="Syntra is restarting">
            Reconnects on its own. Do not reload.
          </Alert>
        </div>
      )}

      {!data && loading && (
        <Panel>
          <SkeletonRows rows={3} cols={2} />
        </Panel>
      )}

      {data && (
        <div className="space-y-4">
          <Panel title="This deployment">
            <div className="space-y-3 p-4">
              <p className="text-ink">
                Running{' '}
                <strong className="font-semibold">{data.current}</strong>
              </p>
              {!data.updatable && data.reason && (
                // Not an error tone. A developer checkout being un-updatable
                // is the correct state for a developer checkout, and colouring
                // it red teaches people to ignore red.
                <Alert tone="info" title="Not updatable from here">
                  {data.reason}
                </Alert>
              )}
            </div>
          </Panel>

          {progress && (
            <Panel
              title="Last update"
              actions={
                progress.running ? (
                  <StateBadge state="running">In progress</StateBadge>
                ) : progress.step === 'succeeded' ? (
                  <StateBadge state="healthy">Complete</StateBadge>
                ) : progress.step === 'rolled_back' ? (
                  <StateBadge state="attention">Undone</StateBadge>
                ) : progress.step === 'failed' ? (
                  <StateBadge state="blocked">Failed</StateBadge>
                ) : undefined
              }
            >
              <div className="space-y-2 p-4">
                <p className="text-ink">
                  {STEP_TEXT[progress.step] ?? progress.step}
                  {progress.running && <span className="text-muted"> — in progress</span>}
                </p>
                {progress.detail && <p className="text-muted">{progress.detail}</p>}
                {progress.step === 'rolled_back' && (
                  <Alert tone="warning" title="Update rolled back">
                    Previous version and database restored. Changes made during
                    the update are lost.
                  </Alert>
                )}
                {progress.step === 'failed' && (
                  <Alert tone="danger" title="Update failed">
                    {progress.detail}
                  </Alert>
                )}
              </div>
            </Panel>
          )}

          {data.updatable && (
            <Panel title="Available">
              {/* A FAILED LOOKUP IS NOT AN EMPTY ONE. This read "Nothing to
                  show" for both, with the reason as body text under it, so a
                  revoked token and a healthy deployment on the newest release
                  presented the same heading -- and the heading is what a
                  reader takes away. The reason was always here; what was
                  missing was saying it had gone wrong. */}
              {latest === null && (
                <div className="p-4">
                  <Alert tone="warning" title="Could not check for updates">
                    {data.reason ??
                      'No releases found.'}
                  </Alert>
                </div>
              )}

              {latest !== null && !data.updateAvailable && (
                <div className="p-4 text-ink">
                  This is the newest release ({latest.version}).
                </div>
              )}

              {latest !== null && data.updateAvailable && (
                <div className="space-y-4 p-4">
                  <p className="text-ink">
                    <strong className="font-semibold">{latest.version}</strong>
                    {latest.released && (
                      <span className="text-muted">
                        {' '}
                        · released {latest.released.slice(0, 10)}
                      </span>
                    )}
                  </p>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="font-semibold text-ink">Before you update</h3>
                      <Button size="sm" variant="secondary" loading={checking} disabled={checking} onClick={() => void check()}>
                        Check again
                      </Button>
                    </div>
                    {preflightError && <Alert tone="warning">{preflightError}</Alert>}
                    {!preflight && checking && <SkeletonRows rows={3} cols={2} />}
                    {preflight && preflight.checks.length > 0 && (
                      <ul aria-label="Update checks" className="divide-y divide-border-subtle rounded-panel border border-border-subtle">
                        {preflight.checks.map((item) => (
                          <li key={item.id} className="flex flex-col gap-1 p-3 sm:flex-row sm:gap-4">
                            <div className="w-28 shrink-0">
                              <Status tone={CHECK_STATUS[item.status].tone} glyph={CHECK_STATUS[item.status].glyph}>
                                {CHECK_STATUS[item.status].label}
                              </Status>
                            </div>
                            <div className="min-w-0 space-y-1">
                              <p className="font-medium text-ink">{item.title}</p>
                              <p className="text-sm text-muted">{item.detail}</p>
                              {item.items && item.items.length > 0 && (
                                <ul className="ml-4 list-disc space-y-0.5 break-words text-sm text-muted">
                                  {item.items.map((line) => (
                                    <li key={line}>{line}</li>
                                  ))}
                                </ul>
                              )}
                              {item.href && item.status !== 'pass' && (
                                <Link className="text-sm text-primary underline" to={item.href}>
                                  Go to Backups
                                </Link>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {(preflight && preflight.releases.length > 1 ? preflight.releases : [{ version: latest.version, released: latest.released, notes: latest.notes }])
                    .filter((item) => item.notes)
                    .reverse()
                    .map((item, index) => (
                      <details key={item.version} open={index === 0} className="rounded-panel border border-border-subtle bg-surface-2">
                        <summary className="cursor-pointer p-3 font-medium text-ink">{`${item.version} release notes`}</summary>
                        <div className="whitespace-pre-wrap break-words px-3 pb-3 text-ink">{item.notes}</div>
                      </details>
                    ))}

                  {/* Not merely `disabled`: `disabled` still leaves an
                      element for `getByRole` to find, so a page that had
                      launched an update and only disabled this button was
                      still, technically, "offering" it. While this page has
                      launched something and has not yet seen it stop, there
                      is nothing to offer. */}
                  {!confirming && !launched && (
                    <div className="flex flex-wrap items-center justify-end gap-3">
                      {preflight && !preflight.ready && preflight.checks.length > 0 && (
                        <p className="text-sm text-danger">Fix the blocked check first.</p>
                      )}
                      <Button
                        disabled={busy || (progress?.running ?? false) || (preflight !== null && !preflight.ready && preflight.checks.length > 0)}
                        onClick={() => setConfirming(true)}
                      >
                        Update to {latest.version}
                      </Button>
                    </div>
                  )}

                  {confirming && (
                    <div className="space-y-3">
                      {/* Says what happens, in order, before it happens. A
                          confirmation that asks "are you sure?" without saying
                          what follows is one people click through. */}
                      <Alert tone="warning" title="What this will do">
                        <ul className="ml-4 list-disc space-y-1">
                          <li>Back up the database; stop if that fails</li>
                          <li>Apply database changes</li>
                          <li>
                            <strong className="font-semibold">
                              Sign-in unavailable for about a minute
                            </strong>
                            ; existing sessions kept
                          </li>
                          {data.rollback === 'manual' ? (
                            <li>Keep the files of {data.current} and a database dump; a failed update is not rolled back</li>
                          ) : (
                            <li>Roll back to {data.current} automatically if it fails</li>
                          )}
                        </ul>
                      </Alert>
                      <div className="flex justify-end gap-2">
                        <Button
                          loading={busy}
                          disabled={busy}
                          onClick={() => void start(latest.version)}
                        >
                          Update now
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={() => setConfirming(false)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </Panel>
          )}
        </div>
      )}
    </>
  );
}
