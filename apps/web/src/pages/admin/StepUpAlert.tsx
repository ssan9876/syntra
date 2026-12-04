import { useLocation, useNavigate } from 'react-router-dom';
import { Alert, Button } from '@syntra/ui';
import { ApiError } from '../../session/api.js';

/** The server's sentence when `cause` is a 403 `step-up-required`, else null. */
export function stepUpDetail(cause: unknown): string | null {
  if (!(cause instanceof ApiError) || cause.kind !== 'step-up-required') return null;
  return cause.problem.detail ?? cause.problem.title;
}

/**
 * A refusal for want of a recent elevation, with the way through: elevate,
 * then come back to this page.
 */
export function StepUpAlert({ detail }: { detail: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <Alert tone="warning" title="Confirm it is you first">
      <p>{detail}</p>
      <Button
        type="button"
        className="mt-3"
        onClick={() => navigate('/elevate', { state: { from: location } })}
      >
        Confirm it is you
      </Button>
    </Alert>
  );
}
