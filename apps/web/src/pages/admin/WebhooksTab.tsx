import { Fragment, useState } from 'react';
import {
  Alert,
  Button,
  Check,
  Empty,
  ErrorSummary,
  Field,
  FormActions,
  FormSection,
  Panel,
  RowActions,
  SkeletonRows,
  Status,
  Table,
  useToast,
} from '@syntra/ui';
import { DeleteButton } from './DeleteButton.js';
import { useApiResource } from './hooks.js';
import { formFieldErrors, summaryErrors } from './RecordPanel.js';
import { ApiError, api } from '../../session/api.js';
import { formatNow } from '../../i18n/format-now.js';
import { useConsoleT, type ConsoleT } from '../../i18n/console/index.js';

/**
 * The six things an endpoint can subscribe to.
 *
 * Named for what happened, not for the template that says it. There are
 * thirty-odd templates behind these; a screen offering all thirty, or a text
 * box taking `automate-*`, would be a control that needs a paragraph beside it
 * to be usable — which means it is the wrong control.
 *
 * Each of these carried a sentence saying what arrives. Read next to the
 * label it explained, every one of them turned out to be the label again in
 * longer form — "Access ending" was captioned "Access about to expire,
 * expired, or swept away". The labels were doing the work already.
 *
 * What a caption genuinely could have added is the list of templates behind
 * each group, and that is real information: it is thirty-odd names, it lives
 * on the server in `WEBHOOK_EVENT_GROUPS`, and it changes when a template is
 * added. It is not prose, so it does not belong in a sentence — if it is
 * wanted here it should arrive from the API and render as the list it is.
 */
const GROUPS = [
  {
    key: 'access-requests',
    label: 'Access requests',
  },
  {
    key: 'approvals',
    label: 'Approvals waiting',
  },
  {
    key: 'fulfilment',
    label: 'Fulfilment',
  },
  {
    key: 'grant-lifecycle',
    label: 'Access ending',
  },
  {
    key: 'access-reviews',
    label: 'Access reviews',
  },
  {
    key: 'findings',
    label: 'Governance findings',
  },
  // Labels only, like the six above. The docstring records that captions were
  // removed because every one restated its label in longer form.
  {
    key: 'sign-in-security',
    label: 'Sign-in security',
  },
  {
    key: 'credentials',
    label: 'Credentials',
  },
  {
    key: 'configuration',
    label: 'Configuration changes',
  },
  {
    key: 'write-stops',
    label: 'Emergency write stops',
  },
  {
    key: 'data-exports',
    label: 'Data exports',
  },
  {
    key: 'privileged-access',
    label: 'Privileged access',
  },
  // Through the catalog. The labels above are not converted yet.
  {
    key: 'lifecycle-alerts',
    labelKey: 'webhooks.group_lifecycle_alerts',
  },
  {
    key: 'lifecycle-steps',
    labelKey: 'webhooks.group_lifecycle_steps',
  },
] as const;

type Group = (typeof GROUPS)[number];

function groupLabel(t: ConsoleT, group: Group): string {
  return 'labelKey' in group ? t(group.labelKey) : group.label;
}

/** The label of a stored subscription entry: a group's, or the entry itself. */
function entryLabel(t: ConsoleT, entry: string): string {
  const group = GROUPS.find((candidate) => candidate.key === entry);
  return group ? groupLabel(t, group) : entry;
}

interface Endpoint {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  events: string[];
  pending: number;
  failing: number;
  lastFailureAt: string | null;
}

interface Delivery {
  id: string;
  event: string;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  deliveredAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: string;
  state: 'delivered' | 'queued' | 'failed';
}

const when = (iso: string) => formatNow().dateTime(iso);

export function WebhooksTab() {
  const { data, error, loading, reload } = useApiResource<{ endpoints: Endpoint[] }>(
    '/api/admin/webhooks',
  );
  const [adding, setAdding] = useState(false);
  /** Shown once, after a create or a rotate. There is no way to read it back. */
  const [issued, setIssued] = useState<{ name: string; secret: string } | null>(null);
  const [openDeliveries, setOpenDeliveries] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const toast = useToast();
  const t = useConsoleT();

  const endpoints = data?.endpoints ?? [];

  async function act(id: string, run: () => Promise<void>) {
    setBusy(id);
    setFailure(null);
    try {
      await run();
      reload();
    } catch (cause) {
      setFailure(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'Not saved.',
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {/* The action sits with the table it acts on. One header above
          several tabs would need a word saying which tab its button
          applied to. */}
      <div className="mb-4 flex justify-end">
        <Button variant="primary" onClick={() => setAdding(true)}>
            New endpoint
          </Button>
      </div>

      {error && <Alert tone="danger">{error}</Alert>}
      {failure && <Alert tone="danger">{failure}</Alert>}

      {issued && (
        <SecretPanel
          name={issued.name}
          secret={issued.secret}
          onDone={() => setIssued(null)}
        />
      )}

      {adding && (
        <EndpointForm
          onCancel={() => setAdding(false)}
          onCreated={(endpoint, secret) => {
            setAdding(false);
            setIssued({ name: endpoint.name, secret });
            reload();
          }}
        />
      )}

      {!error && (
        <Panel>
          {loading && <SkeletonRows rows={3} cols={4} />}
          {!loading && endpoints.length === 0 && !adding && (
            <div className="p-6">
              <Empty title="No webhooks yet" />
            </div>
          )}

          {!loading && endpoints.length > 0 && (
            <Table>
              <thead>
                <tr>
                  <th scope="col">Endpoint</th>
                  <th scope="col">Sends</th>
                  <th scope="col">State</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {endpoints.map((endpoint) => (
                  // A keyed Fragment, not `<>`: a row and its activity panel
                  // are two siblings for one endpoint, and a bare fragment
                  // carries no key for React to reconcile them by.
                  <Fragment key={endpoint.id}>
                    <tr>
                      <td>
                        <div className="font-medium text-ink">{endpoint.name}</div>
                        <div className="font-mono text-sm text-muted">{endpoint.url}</div>
                      </td>
                      <td>
                        {endpoint.events.length === 0 ? (
                          <Status tone="neutral">Everything</Status>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {endpoint.events.map((event) => (
                              <Status key={event} tone="neutral">
                                {entryLabel(t, event)}
                              </Status>
                            ))}
                          </div>
                        )}
                      </td>
                      <td>
                        <Health endpoint={endpoint} />
                      </td>
                      <td>
                        <RowActions
                          destructive={
                            // The console's standard destruction control, and
                            // this is genuinely one: deleting an endpoint
                            // destroys its signing secret and every delivery
                            // still queued for it, and neither comes back.
                            <DeleteButton
                              path={`/api/admin/webhooks/${endpoint.id}`}
                              label="endpoint"
                              confirmWord={endpoint.name}
                              warning="Deletes its signing secret and queued deliveries."
                              onDeleted={reload}
                            />
                          }
                        >
                          <Button
                            variant="ghost"
                            onClick={() =>
                              setOpenDeliveries(
                                openDeliveries === endpoint.id ? null : endpoint.id,
                              )
                            }
                          >
                            {openDeliveries === endpoint.id ? 'Hide activity' : 'Activity'}
                          </Button>
                          <Button
                            variant="ghost"
                            disabled={busy === endpoint.id}
                            onClick={() =>
                              act(endpoint.id, async () => {
                                await api(`/api/admin/webhooks/${endpoint.id}`, {
                                  method: 'PUT',
                                  body: JSON.stringify({ enabled: !endpoint.enabled }),
                                });
                                toast({
                                  tone: 'success',
                                  title: endpoint.enabled
                                    ? `${endpoint.name} paused`
                                    : `${endpoint.name} resumed`,
                                });
                              })
                            }
                          >
                            {endpoint.enabled ? 'Pause' : 'Resume'}
                          </Button>
                          <Button
                            variant="ghost"
                            disabled={busy === endpoint.id}
                            onClick={() =>
                              act(endpoint.id, async () => {
                                const result = await api<{ secret: string }>(
                                  `/api/admin/webhooks/${endpoint.id}/secret`,
                                  { method: 'POST' },
                                );
                                setIssued({ name: endpoint.name, secret: result.secret });
                              })
                            }
                          >
                            New secret
                          </Button>
                        </RowActions>
                      </td>
                    </tr>
                    {openDeliveries === endpoint.id && (
                      <tr>
                        <td colSpan={4} className="bg-surface-2">
                          <Deliveries endpointId={endpoint.id} onChanged={reload} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      )}
    </>
  );
}

/**
 * One chip that says whether this integration is working.
 *
 * Three states, and the failing one wins: an endpoint with four delivered and
 * one abandoned needs the abandoned one read, and an average would hide it.
 */
function Health({ endpoint }: { endpoint: Endpoint }) {
  if (!endpoint.enabled) return <Status tone="neutral">Paused</Status>;
  if (endpoint.failing > 0) {
    return (
      <Status tone="danger">
        {endpoint.failing} not delivered
      </Status>
    );
  }
  if (endpoint.pending > 0) return <Status tone="warning">{endpoint.pending} queued</Status>;
  return <Status tone="active">Delivering</Status>;
}

/**
 * The secret, at the one moment it can still be copied somewhere useful.
 *
 * It is not stored anywhere this screen can read, so there is no second
 * chance and no "show again" — which is why the panel is a step to dismiss
 * rather than a line in a table. `New secret` issues another.
 */
function SecretPanel({
  name,
  secret,
  onDone,
}: {
  name: string;
  secret: string;
  onDone(): void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mb-4">
      <Panel>
      <div className="p-5">
        <h2 className="font-semibold text-ink">Signing secret for {name}</h2>
        <p className="mt-1 text-muted">Shown once — copy it now.</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 overflow-x-auto rounded-panel bg-surface-2 px-3 py-2 font-mono text-sm text-ink">
            {secret}
          </code>
          <Button
            variant="secondary"
            onClick={() => {
              void navigator.clipboard?.writeText(secret);
              setCopied(true);
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </Button>
          <Button variant="primary" onClick={onDone}>
            Done
          </Button>
        </div>
      </div>
      </Panel>
    </div>
  );
}

function EndpointForm({
  onCancel,
  onCreated,
}: {
  onCancel(): void;
  onCreated(endpoint: Endpoint, secret: string): void;
}) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const t = useConsoleT();
  const dirty = name !== '' || url !== '' || events.length > 0;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    setFields({});
    try {
      const created = await api<{ endpoint: Endpoint; secret: string }>(
        '/api/admin/webhooks',
        {
          method: 'POST',
          body: JSON.stringify({ name, url, enabled: true, events }),
        },
      );
      onCreated(created.endpoint, created.secret);
    } catch (cause) {
      const marked = formFieldErrors(cause);
      setFields(marked);
      setProblem(
        Object.keys(marked).length > 0
          ? null
          : cause instanceof ApiError
            ? (cause.problem.detail ?? cause.problem.title)
            : 'Not saved.',
      );
    } finally {
      setBusy(false);
    }
  }

  const toggle = (key: string, on: boolean) =>
    setEvents((current) =>
      on ? [...current, key] : current.filter((entry) => entry !== key),
    );

  return (
    <div className="mb-4">
      <Panel>
      <form onSubmit={submit} noValidate className="space-y-6 p-4">
        <ErrorSummary
          errors={summaryErrors(fields, { name: 'Name', url: 'Address', events: 'Send' }, problem)}
          {...(Object.keys(fields).length === 0 ? { title: 'Not created' } : {})}
        />

        <FormSection title="Endpoint">
          <Field
            name="name"
            label="Name"
            value={name}
            onChange={setName}
            required
            autoFocus
            error={fields.name}
          />
          <Field
            name="url"
            label="Address"
            value={url}
            onChange={setUrl}
            required
            placeholder="https://"
            error={fields.url}
          />
        </FormSection>

        {/* Nothing ticked means everything, which is what the server does with
            an empty list. Said as the section's state — beside its title,
            where a reader deciding whether to tick anything is looking —
            rather than as a sentence under the boxes. */}
        <FormSection
          title="Send"
          status={
            <span className="text-muted">
              {events.length === 0
                ? 'Everything'
                : `${events.length} of ${GROUPS.length}`}
            </span>
          }
        >
          <fieldset className="grid gap-3 sm:col-span-2 sm:grid-cols-2">
            <legend className="sr-only">Send</legend>
            {GROUPS.map((group) => (
              <Check
                key={group.key}
                checked={events.includes(group.key)}
                onChange={(on) => toggle(group.key, on)}
                label={groupLabel(t, group)}
              />
            ))}
          </fieldset>
        </FormSection>

        <FormActions
          status={dirty ? <span className="text-muted">Unsaved changes</span> : null}
        >
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            Create and show secret
          </Button>
        </FormActions>
      </form>
      </Panel>
    </div>
  );
}

/**
 * What this endpoint has been sent lately.
 *
 * The answer to "the integration stopped working", which is the only question
 * anybody opens this for. A delivery that has spent its attempts offers the
 * one action that helps.
 */
function Deliveries({
  endpointId,
  onChanged,
}: {
  endpointId: string;
  onChanged(): void;
}) {
  const { data, error, loading, reload } = useApiResource<{ deliveries: Delivery[] }>(
    `/api/admin/webhooks/${endpointId}/deliveries`,
  );
  const [busy, setBusy] = useState<string | null>(null);
  /** A refused retry. It had no catch, so a 403 read as a dead button. */
  const [retryProblem, setRetryProblem] = useState<string | null>(null);

  if (loading && !data) return <SkeletonRows rows={3} cols={3} />;
  if (error) return <Alert tone="danger">{error}</Alert>;

  const deliveries = data?.deliveries ?? [];
  if (deliveries.length === 0) {
    return (
      <div className="p-5 text-muted">Nothing sent yet</div>
    );
  }

  return (
    <div className="space-y-3 p-3">
      {retryProblem && <Alert tone="danger">{retryProblem}</Alert>}
      <Table tight>
        <thead>
          <tr>
            <th scope="col">Event</th>
            <th scope="col">When</th>
            <th scope="col">Result</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border-subtle">
          {deliveries.map((delivery) => (
            <tr key={delivery.id}>
              <td className="font-mono text-sm">{delivery.event}</td>
              <td className="whitespace-nowrap">{when(delivery.createdAt)}</td>
              <td>
                {delivery.state === 'delivered' && (
                  <Status tone="active">Delivered</Status>
                )}
                {delivery.state === 'queued' && (
                  <Status tone="warning">
                    Retrying at {when(delivery.nextAttemptAt)}
                  </Status>
                )}
                {delivery.state === 'failed' && (
                  <Status tone="danger">
                    {/* The receiver's status where there was one, and the
                        transport's own words where there was not. Never a
                        response body — see `httpPoster`. */}
                    {delivery.lastStatus !== null
                      ? `Refused with ${delivery.lastStatus}`
                      : (delivery.lastError ?? 'Not delivered')}
                  </Status>
                )}
              </td>
              <td>
                {delivery.state === 'failed' && (
                  <Button
                    variant="ghost"
                    disabled={busy === delivery.id}
                    onClick={async () => {
                      setBusy(delivery.id);
                      setRetryProblem(null);
                      try {
                        await api(
                          `/api/admin/webhooks/${endpointId}/deliveries/${delivery.id}/retry`,
                          { method: 'POST' },
                        );
                        reload();
                        onChanged();
                      } catch (cause) {
                        setRetryProblem(
                          cause instanceof ApiError
                            ? (cause.problem.detail ?? cause.problem.title)
                            : 'Resend failed.',
                        );
                      } finally {
                        setBusy(null);
                      }
                    }}
                  >
                    Send again
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
