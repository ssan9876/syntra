import { useState } from 'react';
import { Alert, Button, Check, Dialog, Empty, Field, Panel, Select, SkeletonRows, Status, Table } from '@syntra/ui';
import { ApiError, api } from '../../session/api.js';
import { useApiResource } from './hooks.js';
import { formatNow } from '../../i18n/format-now.js';

type Transport = 'https' | 'syslog';
type Format = 'json' | 'splunk-hec' | 'cef';
type Outcome = 'success' | 'failure';

export interface AuditStream {
  id: string;
  name: string;
  enabled: boolean;
  transport: Transport;
  format: Format;
  url: string | null;
  host: string | null;
  port: number | null;
  tls: boolean;
  authHeader: string | null;
  hasCredential: boolean;
  actionPrefixes: string[];
  outcome: Outcome | null;
  cursor: number;
  behind: number;
  status: 'delivering' | 'behind' | 'failing' | 'paused';
  lastDeliveredAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  consecutiveFailures: number;
}

const FORMAT_LABEL: Record<Format, string> = { json: 'JSON', 'splunk-hec': 'Splunk HEC', cef: 'CEF' };
const FORMATS: Record<Transport, Format[]> = { https: ['json', 'splunk-hec'], syslog: ['json', 'cef'] };

const OUTCOME_LABEL: Record<Outcome, string> = { success: 'Successes only', failure: 'Failures only' };

const when = (iso: string | null) => (iso ? formatNow().dateTime(iso) : 'Never');
const destination = (s: AuditStream) =>
  s.transport === 'https' ? (s.url ?? '') : `${s.host}:${s.port}${s.tls ? ' (TLS)' : ''}`;
/** "auth., user. · Failures only"; empty for a stream that sends everything. */
const filterText = (s: AuditStream) =>
  [s.actionPrefixes.join(', '), s.outcome ? OUTCOME_LABEL[s.outcome] : ''].filter(Boolean).join(' · ');

function problemText(cause: unknown, fallback: string): string {
  return cause instanceof ApiError ? (cause.problem.detail ?? cause.problem.title) : fallback;
}

/**
 * Settings -> SIEM: where the tenant's audit log is streamed. Every audit
 * event, in order, over HTTPS or syslog; a destination that is down gets the
 * same events when it is back, never a gap.
 */
export function SiemTab() {
  const { data, error, loading, reload } = useApiResource<{ streams: AuditStream[] }>('/api/admin/audit-streams');
  const [editing, setEditing] = useState<AuditStream | 'new' | null>(null);
  const [deleting, setDeleting] = useState<AuditStream | null>(null);
  const [history, setHistory] = useState<AuditStream | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; title: string; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function test(stream: AuditStream) {
    setBusy(stream.id);
    setNotice(null);
    try {
      await api(`/api/admin/audit-streams/${stream.id}/test`, { method: 'POST', body: '{}' });
      setNotice({ ok: true, title: 'Test event accepted', text: `${stream.name}: ${destination(stream)}` });
    } catch (cause) {
      setNotice({ ok: false, title: 'Test event not accepted', text: problemText(cause, 'No answer.') });
    } finally {
      setBusy(null);
    }
  }

  async function setEnabled(stream: AuditStream, enabled: boolean) {
    setBusy(stream.id);
    try {
      await api(`/api/admin/audit-streams/${stream.id}`, {
        method: 'PUT',
        body: JSON.stringify({ ...bodyOf(stream), enabled }),
      });
      reload();
    } catch (cause) {
      setNotice({ ok: false, title: 'Not changed', text: problemText(cause, 'Request failed.') });
    } finally {
      setBusy(null);
    }
  }

  const streams = data?.streams ?? [];

  return (
    <div className="space-y-4">
      {notice ? (
        <Alert tone={notice.ok ? 'success' : 'danger'} title={notice.title}>
          {notice.text}
        </Alert>
      ) : null}
      <Panel
        title="SIEM streams"
        actions={
          <Button size="sm" variant="primary" onClick={() => setEditing('new')}>
            Add stream
          </Button>
        }
      >
        {loading && !data ? (
          <SkeletonRows rows={3} />
        ) : error ? (
          <div className="p-4">
            <Alert tone="danger">{error}</Alert>
          </div>
        ) : streams.length === 0 ? (
          <Empty title="No streams yet" />
        ) : (
          <Table stackOnPhone label="SIEM streams">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Destination</th>
                <th scope="col">Format</th>
                <th scope="col">Status</th>
                <th scope="col">Last delivered</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {streams.map((stream) => (
                <tr key={stream.id}>
                  <th scope="row" className="font-medium">
                    {stream.name}
                    {filterText(stream) ? <p className="text-sm font-normal text-muted">{filterText(stream)}</p> : null}
                  </th>
                  <td className="max-w-xs break-all font-mono text-sm">{destination(stream)}</td>
                  <td>{FORMAT_LABEL[stream.format]}</td>
                  <td>
                    <StreamStatus stream={stream} />
                  </td>
                  <td className="whitespace-nowrap">{when(stream.lastDeliveredAt)}</td>
                  <td>
                    <div className="row-actions">
                      <Button size="sm" variant="secondary" loading={busy === stream.id} onClick={() => void test(stream)}>
                        Test
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => setHistory(stream)}>
                        History
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => setEditing(stream)}>
                        Edit
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy === stream.id} onClick={() => void setEnabled(stream, !stream.enabled)}>
                        {stream.enabled ? 'Pause' : 'Resume'}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setDeleting(stream)}>
                        Delete
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
      <p className="text-sm text-muted">
        To poll instead, read <code>GET /api/admin/audit/stream</code> with an API token holding <code>audit.read</code>.
      </p>
      {editing ? (
        <StreamDialog
          stream={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      ) : null}
      {history ? (
        <HistoryDialog
          stream={history}
          onClose={() => setHistory(null)}
          onMoved={(moved) => {
            setHistory(moved);
            void reload();
          }}
        />
      ) : null}
      {deleting ? (
        <Dialog
          open
          onClose={() => setDeleting(null)}
          title={`Delete ${deleting.name}?`}
          actions={
            <>
              <Button variant="secondary" onClick={() => setDeleting(null)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={() =>
                  void api(`/api/admin/audit-streams/${deleting.id}`, { method: 'DELETE' })
                    .then(() => {
                      setDeleting(null);
                      return reload();
                    })
                    .catch((cause: unknown) => setNotice({ ok: false, title: 'Not deleted', text: problemText(cause, 'Request failed.') }))
                }
              >
                Delete
              </Button>
            </>
          }
        >
          <p>{destination(deleting)} stops receiving the audit log.</p>
        </Dialog>
      ) : null}
    </div>
  );
}

function StreamStatus({ stream }: { stream: AuditStream }) {
  switch (stream.status) {
    case 'paused':
      return <Status tone="neutral" glyph="minus">Paused</Status>;
    case 'failing':
      return (
        <div className="space-y-1">
          <Status tone="danger" glyph="blocked">Failing</Status>
          <p className="text-sm text-danger">{stream.lastError}</p>
        </div>
      );
    case 'behind':
      return <Status tone="warning" glyph="clock">{`Behind by ${formatNow().number(stream.behind)}`}</Status>;
    default:
      return <Status tone="active" glyph="check">Delivering</Status>;
  }
}

interface Draft {
  name: string;
  transport: Transport;
  format: Format;
  url: string;
  host: string;
  port: string;
  tls: boolean;
  authHeader: string;
  credential: string;
  startFrom: 'now' | 'beginning';
  enabled: boolean;
  actionPrefixes: string;
  outcome: Outcome | '';
}

function bodyOf(stream: AuditStream) {
  return {
    name: stream.name,
    enabled: stream.enabled,
    transport: stream.transport,
    format: stream.format,
    url: stream.url,
    host: stream.host,
    port: stream.port,
    tls: stream.tls,
    authHeader: stream.authHeader,
    actionPrefixes: stream.actionPrefixes,
    outcome: stream.outcome,
  };
}

function StreamDialog({ stream, onClose, onSaved }: { stream: AuditStream | null; onClose(): void; onSaved(): void }) {
  const [draft, setDraft] = useState<Draft>({
    name: stream?.name ?? '',
    transport: stream?.transport ?? 'https',
    format: stream?.format ?? 'json',
    url: stream?.url ?? '',
    host: stream?.host ?? '',
    port: stream?.port ? String(stream.port) : '6514',
    tls: stream?.tls ?? true,
    authHeader: stream?.authHeader ?? 'Authorization',
    credential: '',
    startFrom: 'now',
    enabled: stream?.enabled ?? true,
    actionPrefixes: stream?.actionPrefixes.join(', ') ?? '',
    outcome: stream?.outcome ?? '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }));

  function setTransport(transport: Transport) {
    setDraft((current) => ({ ...current, transport, format: FORMATS[transport].includes(current.format) ? current.format : 'json' }));
  }

  async function save() {
    setBusy(true);
    setErrors({});
    setProblem(null);
    const body = {
      name: draft.name,
      enabled: draft.enabled,
      transport: draft.transport,
      format: draft.format,
      url: draft.transport === 'https' ? draft.url : null,
      host: draft.transport === 'syslog' ? draft.host : null,
      port: draft.transport === 'syslog' ? Number(draft.port) || null : null,
      tls: draft.tls,
      authHeader: draft.transport === 'https' ? draft.authHeader || null : null,
      actionPrefixes: draft.actionPrefixes.split(',').map((prefix) => prefix.trim()).filter(Boolean),
      outcome: draft.outcome || null,
      // Blank on an existing stream keeps the stored credential.
      ...(draft.credential ? { credential: draft.credential } : stream ? {} : { credential: null }),
      ...(stream ? {} : { startFrom: draft.startFrom }),
    };
    try {
      await api(stream ? `/api/admin/audit-streams/${stream.id}` : '/api/admin/audit-streams', {
        method: stream ? 'PUT' : 'POST',
        body: JSON.stringify(body),
      });
      onSaved();
    } catch (cause) {
      const fieldErrors = cause instanceof ApiError ? (cause.problem as { errors?: { path: string; message: string }[] }).errors : undefined;
      if (fieldErrors?.length) {
        setErrors(Object.fromEntries(fieldErrors.map((e) => [e.path, e.message])));
      } else {
        setProblem(problemText(cause, 'Not saved.'));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={stream ? `Edit ${stream.name}` : 'Add SIEM stream'}
      actions={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={busy || !draft.name} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Name" value={draft.name} onChange={(v) => set('name', v)} error={errors['name']} />
        <Select
          label="Send over"
          value={draft.transport}
          onChange={(v) => setTransport(v as Transport)}
          options={[
            { value: 'https', label: 'HTTPS' },
            { value: 'syslog', label: 'Syslog (TCP)' },
          ]}
        />
        <Select
          label="Format"
          value={draft.format}
          onChange={(v) => set('format', v as Format)}
          options={FORMATS[draft.transport].map((format) => ({ value: format, label: FORMAT_LABEL[format] }))}
          error={errors['format']}
        />
        {draft.transport === 'https' ? (
          <>
            <Field
              label="URL"
              value={draft.url}
              onChange={(v) => set('url', v)}
              placeholder={draft.format === 'splunk-hec' ? 'https://splunk.example.com:8088/services/collector/event' : 'https://'}
              error={errors['url']}
            />
            <Field label="Header" value={draft.authHeader} onChange={(v) => set('authHeader', v)} error={errors['authHeader']} />
            <Field
              label="Header value"
              type="password"
              autoComplete="off"
              value={draft.credential}
              onChange={(v) => set('credential', v)}
              placeholder={stream?.hasCredential ? 'Unchanged' : draft.format === 'splunk-hec' ? 'Splunk <token>' : 'Bearer <token>'}
            />
          </>
        ) : (
          <>
            <Field label="Host" value={draft.host} onChange={(v) => set('host', v)} error={errors['host']} />
            <Field label="Port" inputMode="numeric" value={draft.port} onChange={(v) => set('port', v)} error={errors['port']} />
            <Check label="TLS" checked={draft.tls} onChange={(v) => set('tls', v)} />
          </>
        )}
        <Field
          label="Actions starting with"
          value={draft.actionPrefixes}
          onChange={(v) => set('actionPrefixes', v)}
          placeholder="All actions, or e.g. auth., user."
          error={errors['actionPrefixes']}
        />
        <Select
          label="Outcome"
          value={draft.outcome}
          onChange={(v) => set('outcome', v as Draft['outcome'])}
          options={[
            { value: '', label: 'Any' },
            { value: 'failure', label: OUTCOME_LABEL.failure },
            { value: 'success', label: OUTCOME_LABEL.success },
          ]}
        />
        {stream ? null : (
          <Select
            label="Start with"
            value={draft.startFrom}
            onChange={(v) => set('startFrom', v as Draft['startFrom'])}
            options={[
              { value: 'now', label: 'New events only' },
              { value: 'beginning', label: 'The whole audit log' },
            ]}
          />
        )}
        {problem ? <Alert tone="danger">{problem}</Alert> : null}
      </div>
    </Dialog>
  );
}

interface Delivery {
  id: string;
  at: string;
  kind: 'batch' | 'test';
  firstSequence: number | null;
  lastSequence: number | null;
  count: number;
  ok: boolean;
  error: string | null;
  durationMs: number;
}

type ResendFrom = 'time' | 'sequence' | 'beginning' | 'now';

/** `datetime-local` is wall-clock time in the browser's zone; the server takes an instant. */
const toInstant = (local: string) => new Date(local).toISOString();

const sent = (d: Delivery) =>
  d.kind === 'test'
    ? 'Test event'
    : d.firstSequence === d.lastSequence
      ? `#${d.firstSequence}`
      : `#${formatNow().number(d.firstSequence ?? 0)}–${formatNow().number(d.lastSequence ?? 0)} (${formatNow().number(d.count)})`;

/** A stream's deliveries, newest first, and Resend: move where delivery continues from. */
function HistoryDialog({ stream, onClose, onMoved }: { stream: AuditStream; onClose(): void; onMoved(stream: AuditStream): void }) {
  const { data, error, loading, reload } = useApiResource<{ deliveries: Delivery[] }>(
    `/api/admin/audit-streams/${stream.id}/deliveries`,
  );
  const [resending, setResending] = useState(false);
  const [from, setFrom] = useState<ResendFrom>('time');
  const [at, setAt] = useState('');
  const [sequence, setSequence] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const deliveries = data?.deliveries ?? [];

  async function resend() {
    setBusy(true);
    setProblem(null);
    const body =
      from === 'time'
        ? { from, at: toInstant(at) }
        : from === 'sequence'
          ? { from, sequence: Number(sequence) }
          : { from };
    try {
      const result = await api<{ stream: AuditStream }>(`/api/admin/audit-streams/${stream.id}/replay`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setResending(false);
      onMoved(result.stream);
      reload();
    } catch (cause) {
      setProblem(problemText(cause, 'Not moved.'));
    } finally {
      setBusy(false);
    }
  }

  const ready = from === 'time' ? at !== '' : from === 'sequence' ? Number(sequence) >= 1 : true;

  return (
    <Dialog
      open
      onClose={onClose}
      title={resending ? `Resend to ${stream.name}` : `${stream.name} history`}
      actions={
        resending ? (
          <>
            <Button variant="secondary" disabled={busy} onClick={() => setResending(false)}>
              Back
            </Button>
            <Button variant="primary" loading={busy} disabled={busy || !ready} onClick={() => void resend()}>
              {from === 'now' ? 'Skip to now' : 'Resend'}
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={() => setResending(true)}>
              Resend…
            </Button>
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          </>
        )
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-muted">
          {`Sent up to event #${formatNow().number(stream.cursor)}. ${formatNow().number(stream.behind)} waiting.`}
        </p>
        {resending ? (
          <>
            <Select
              label="Resend from"
              value={from}
              onChange={(v) => setFrom(v as ResendFrom)}
              options={[
                { value: 'time', label: 'A date and time' },
                { value: 'sequence', label: 'An event number' },
                { value: 'beginning', label: 'The whole audit log' },
                { value: 'now', label: 'Now (skip events not yet sent)' },
              ]}
            />
            {from === 'time' ? <Field label="From" type="datetime-local" value={at} onChange={setAt} /> : null}
            {from === 'sequence' ? (
              <Field label="Event number" inputMode="numeric" value={sequence} onChange={setSequence} />
            ) : null}
            {problem ? <Alert tone="danger">{problem}</Alert> : null}
          </>
        ) : loading && !data ? (
          <SkeletonRows rows={4} />
        ) : error ? (
          <Alert tone="danger">{error}</Alert>
        ) : deliveries.length === 0 ? (
          <Empty title="No deliveries yet" />
        ) : (
          <Table stackOnPhone label="Deliveries" tight>
            <thead>
              <tr>
                <th scope="col">At</th>
                <th scope="col">Events</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((delivery) => (
                <tr key={delivery.id}>
                  <td className="whitespace-nowrap">{when(delivery.at)}</td>
                  <td className="whitespace-nowrap">{sent(delivery)}</td>
                  <td>
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {delivery.ok ? (
                          <Status tone="active" glyph="check">Accepted</Status>
                        ) : (
                          <Status tone="danger" glyph="blocked">Refused</Status>
                        )}
                        <span className="whitespace-nowrap text-sm text-muted">{`${formatNow().number(delivery.durationMs)} ms`}</span>
                      </div>
                      {delivery.error ? <p className="break-words text-sm text-danger">{delivery.error}</p> : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </div>
    </Dialog>
  );
}
