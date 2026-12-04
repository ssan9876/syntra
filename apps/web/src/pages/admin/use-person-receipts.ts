import { useCallback, useEffect, useRef, useState } from 'react';
import { useToast } from '@syntra/ui';
import { ApiError, api } from '../../session/api.js';
import { usePoll } from '../../session/use-poll.js';
import { isInFlight } from './lifecycle-verdict.js';
import type { PersonProvisionReceipt } from './provision-on-create.js';

const POLL_MS = 3000;

export interface PersonReceipts {
  /** `null` until the first answer, so "none recorded" is never guessed. */
  receipts: PersonProvisionReceipt[] | null;
  problem: string | null;
  /** 403: this operator may not read provisioning. Not an error to show. */
  forbidden: boolean;
  updatedAt: Date | null;
  refreshing: boolean;
  busy: string | null;
  reload(): void;
  retry(receipt: PersonProvisionReceipt): Promise<void>;
}

/**
 * One person's provisioning receipts, shared by the verdict in the header,
 * the summary and the evidence table — one fetch, so the three cannot show
 * different moments.
 *
 * It polls only while something is still moving on its own (queued,
 * planning, applying). The old panel polled every three seconds forever,
 * including on a person whose every target had been observed a month ago;
 * a settled receipt does not change until somebody retries it, and a retry
 * restarts the poll.
 */
export function usePersonReceipts(personId: string): PersonReceipts {
  const toast = useToast();
  const [receipts, setReceipts] = useState<PersonProvisionReceipt[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [polling, setPolling] = useState(false);
  // The person this hook is showing now, so a late answer for another is dropped.
  const shown = useRef(personId);
  shown.current = personId;

  const load = useCallback(async (init?: RequestInit) => {
    const id = personId;
    setRefreshing(true);
    let keepPolling = true;
    try {
      const data = await api<{ receipts: PersonProvisionReceipt[] }>(`/api/admin/persons/${id}/provision-receipts`, init);
      if (shown.current !== id) return;
      const rows = Array.isArray(data.receipts) ? data.receipts : [];
      setReceipts(rows);
      setProblem(null);
      setUpdatedAt(new Date());
      keepPolling = rows.some((row) => isInFlight(row.status));
    } catch (cause) {
      if (shown.current !== id) return;
      if (cause instanceof ApiError && cause.problem.status === 403) {
        setForbidden(true);
        keepPolling = false;
      } else {
        setProblem('Could not load provisioning receipts.');
      }
    } finally {
      if (shown.current === id) setRefreshing(false);
    }
    if (shown.current === id) setPolling(keepPolling);
  }, [personId]);

  useEffect(() => {
    void load();
  }, [load, nonce]);

  usePoll(load, POLL_MS, [], polling, { immediate: false });

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  const retry = useCallback(async (receipt: PersonProvisionReceipt) => {
    setBusy(receipt.id);
    try {
      await api(`/api/admin/persons/${personId}/provision-receipts/${receipt.id}/retry`, { method: 'POST', body: '{}' });
      toast({ tone: 'success', title: `Retry queued for ${receipt.targetName}` });
      setNonce((n) => n + 1);
    } catch (cause) {
      setProblem(cause instanceof ApiError
        ? `Could not retry ${receipt.targetName}: ${cause.problem.detail ?? cause.problem.title}`
        : `Could not retry ${receipt.targetName}. Saved receipts kept.`);
    } finally {
      setBusy(null);
    }
  }, [personId, toast]);

  return { receipts, problem, forbidden, updatedAt, refreshing, busy, reload, retry };
}
