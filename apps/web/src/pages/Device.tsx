import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Alert, Button, Field } from '@syntra/ui';
import type { DeviceApprovalResponse, DeviceLookupResponse } from '@syntra/contracts';
import { AppShell } from '../components/AppShell.js';
import { useT } from '../i18n/LocaleProvider.js';
import { ApiError, api, isRateLimited } from '../session/api.js';
import { routeFor, storeChallenge } from '../mfa/challenge-store.js';

type Step = Exclude<DeviceLookupResponse, { status: 'confirm' }>;
type Confirm = Extract<DeviceLookupResponse, { status: 'confirm' }>;

type View =
  | { kind: 'enter' }
  | { kind: 'confirm'; request: Confirm }
  | { kind: 'done'; outcome: DeviceApprovalResponse };

/**
 * The device verification page (RFC 8628 section 3.3): a person signs in a
 * CLI, a TV or another device with no browser by typing the code it shows.
 *
 * A code in the address (`verification_uri_complete`) is looked up straight
 * away, which changes nothing; approving always takes the confirm screen,
 * which names the application and shows the code. The server runs
 * `authorize()` for that application on lookup and again on approve.
 */
export function Device() {
  const t = useT();
  const navigate = useNavigate();
  const { search } = useLocation();
  const fromAddress = new URLSearchParams(search).get('user_code') ?? '';

  const [code, setCode] = useState(fromAddress);
  const [view, setView] = useState<View>({ kind: 'enter' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** What a refusal says, in the reader's language. */
  function refusal(cause: unknown, typed: string): string {
    if (isRateLimited(cause)) return t('common.rate_limited');
    if (cause instanceof ApiError) {
      if (cause.kind === 'device-code-not-found') return t('device.not_found', { code: typed.trim() });
      if (cause.kind === 'device-code-used') return t('device.used', { code: typed.trim() });
      if (cause.kind === 'not-assigned') return t('device.refused');
    }
    return t('device.failed');
  }

  /**
   * A second factor, a factor to enrol or a password to renew comes first.
   * The step returns here with the code, which is looked up again.
   */
  function takeStep(step: Step, typed: string) {
    const kind = step.status === 'enrol' ? 'enrol' : step.status === 'renew' ? 'renew' : 'verify';
    storeChallenge({
      kind,
      attemptToken: step.attemptToken,
      expiresAt: step.expiresAt,
      factors:
        step.status === 'enrol'
          ? step.enrollableFactors
          : step.status === 'challenge'
            ? step.acceptableFactors
            : [],
      returnTo: `/device?user_code=${encodeURIComponent(typed.trim())}`,
    });
    navigate(routeFor(kind), { replace: true });
  }

  async function lookup(typed: string) {
    setBusy(true);
    setError(null);
    try {
      const result = await api<DeviceLookupResponse>('/api/portal/device/lookup', {
        method: 'POST',
        body: JSON.stringify({ userCode: typed }),
      });
      if (result.status === 'confirm') setView({ kind: 'confirm', request: result });
      else takeStep(result, typed);
    } catch (cause) {
      setView({ kind: 'enter' });
      setError(refusal(cause, typed));
    } finally {
      setBusy(false);
    }
  }

  async function decide(action: 'approve' | 'deny', request: Confirm) {
    setBusy(true);
    setError(null);
    try {
      const result = await api<DeviceApprovalResponse | Step>(`/api/portal/device/${action}`, {
        method: 'POST',
        body: JSON.stringify({ userCode: request.userCode }),
      });
      if (result.status === 'approved' || result.status === 'denied') {
        setView({ kind: 'done', outcome: result });
      } else {
        takeStep(result, request.userCode);
      }
    } catch (cause) {
      // Back to the code box, with the code still in it, so a refusal is
      // read next to what was typed.
      setCode(request.userCode);
      setView({ kind: 'enter' });
      setError(refusal(cause, request.userCode));
    } finally {
      setBusy(false);
    }
  }

  // A code in the address is looked up once, on arrival.
  const looked = useRef(false);
  useEffect(() => {
    if (looked.current || fromAddress === '') return;
    looked.current = true;
    void lookup(fromAddress);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (code.trim() === '') return;
    void lookup(code);
  }

  function startOver() {
    setCode('');
    setError(null);
    setView({ kind: 'enter' });
    navigate('/device', { replace: true });
  }

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-md px-6 py-16">
        {view.kind === 'enter' && (
          <>
            <h1 className="text-lg font-semibold text-ink">{t('device.title')}</h1>
            <form onSubmit={onSubmit} noValidate className="mt-6 space-y-4">
              <Field
                label={t('device.code')}
                value={code}
                onChange={setCode}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                autoFocus
                required
                invalid={Boolean(error)}
              />
              {error && <Alert tone="danger">{error}</Alert>}
              <Button type="submit" variant="primary" loading={busy}>
                {t('common.continue')}
              </Button>
            </form>
          </>
        )}

        {view.kind === 'confirm' && (
          <>
            <h1 className="text-lg font-semibold text-ink">
              {t('device.confirm_title', { application: view.request.application.name })}
            </h1>
            <p className="mt-6 text-sm text-muted">{t('device.confirm_code')}</p>
            <p className="mt-1 font-mono text-2xl tracking-widest text-ink" data-testid="device-code">
              {view.request.userCode}
            </p>
            <div className="mt-6">
              <Alert tone="warning">{t('device.confirm_warning')}</Alert>
            </div>
            <div className="mt-6 flex gap-2">
              <Button
                variant="primary"
                loading={busy}
                onClick={() => void decide('approve', view.request)}
              >
                {t('device.approve')}
              </Button>
              <Button disabled={busy} onClick={() => void decide('deny', view.request)}>
                {t('device.deny')}
              </Button>
            </div>
          </>
        )}

        {view.kind === 'done' && (
          <>
            {view.outcome.status === 'approved' ? (
              <Alert tone="success" title={t('device.approved_title')}>
                {t('device.approved', { application: view.outcome.application.name })}
              </Alert>
            ) : (
              <Alert tone="info" title={t('device.denied_title')}>
                {t('device.denied', { application: view.outcome.application.name })}
              </Alert>
            )}
            <div className="mt-4">
              <Button onClick={startOver}>{t('device.another')}</Button>
            </div>
          </>
        )}
      </div>
    </AppShell>
  );
}
