import { useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Alert, Button, Field, Panel, Select, SkeletonRows } from '@syntra/ui';
import { AppShell } from '../../components/AppShell.js';
import { ApiError, api } from '../../session/api.js';
import { useApiResource } from '../../session/use-api-resource.js';
import { SodWarningNote } from './CatalogPage.js';
import { useT } from '../../i18n/LocaleProvider.js';
import {
  DurationInput,
  formatDuration,
  fromMinutes,
  toMinutes,
  type DurationValue,
} from './DurationInput.js';

interface FormField {
  key: string;
  type: string;
  label: string;
  help?: string;
  required: boolean;
  options?: { value: string; label: string }[];
}

interface ProductForm {
  name: string;
  /**
   * The segregation-of-duties warning, carried from the catalog card to the
   * form (Ruling G-33). The card is where somebody first sees it; this is
   * where the submit button is, and a warning that vanished on the way here
   * would be a warning nobody read.
   */
  sodWarning?: {
    violations: {
      ruleId: string;
      ruleName: string;
      severity: string;
      otherSideHoldings: string[];
    }[];
    hasCritical: boolean;
    hasActiveException: boolean;
  } | null;
  requestInstructions: string | null;
  formSchema: FormField[];
  durationMode: string;
  defaultDurationMinutes: number | null;
  maxDurationMinutes: number | null;
  resources: {
    id: string;
    resourceType: string;
    resourceId: string;
    optional: boolean;
  }[];
}

export function RequestFormPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  /**
   * The grant this request extends, if it is an extension.
   *
   * `submitRequestBody.replacesGrantId` has always existed, `request-service`
   * validates it against a live grant of the caller's, and `fulfil.ts` ends
   * that grant when the new one lands. Nothing ever sent it, so every
   * "extension" was a second grant beside the first.
   */
  const replacesGrantId = params.get('replaces');
  const { data, error, loading } = useApiResource<ProductForm>(
    id === undefined ? null : `/api/portal/automate/catalog/${id}/form`,
  );

  const [values, setValues] = useState<Record<string, string>>({});
  const [justification, setJustification] = useState('');
  // Null until the requester edits it; until then the box shows the
  // product's default, which is what an empty submission would get.
  const [edited, setDuration] = useState<DurationValue | null>(null);
  const duration = edited ?? fromMinutes(data?.defaultDurationMinutes ?? null);
  const t = useT();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const created = await api<{ requestId: string }>(
        '/api/portal/automate/requests',
        {
          method: 'POST',
          body: JSON.stringify({
            productId: id,
            subjectPersonId: undefined,
            justification: justification.trim() === '' ? null : justification,
            formValues: values,
            requestedDurationMinutes: toMinutes(duration),
            replacesGrantId,
          }),
        },
      );
      navigate(`/requests/${created.requestId}`);
    } catch (cause) {
      // The refusal reasons are the useful half: "already held", "no longer
      // eligible", "beyond the cap". Showing "something went wrong" instead
      // would send somebody to support with a question the answer to was
      // already on the wire.
      setProblem(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'The request was not sent. Try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-2xl px-6 py-8">
        {error && <Alert tone="danger">{error}</Alert>}
        {!data && loading && (
          <Panel>
            <SkeletonRows rows={4} cols={2} />
          </Panel>
        )}
        {data && (
          <Panel title={data.name}>
            <div className="space-y-4 p-4">
              {/* The catalog owner's instructions -- content the product
                  carries, not console prose. It was passed to a `Panel`
                  prop that no longer exists, and so silently never shown. */}
              {data.requestInstructions && (
                <p className="max-w-[65ch] whitespace-pre-line text-ink">{data.requestInstructions}</p>
              )}
              {problem && <Alert tone="warning">{problem}</Alert>}

              {data.formSchema.map((field) => (
                <div key={field.key}>
                  {field.type === 'select' ||
                  field.type === 'resourcePicker' ? (
                    <>
                      <Select
                        label={field.label}
                        value={values[field.key] ?? ''}
                        onChange={(value) =>
                          setValues({ ...values, [field.key]: value })
                        }
                        options={[
                          { value: '', label: 'Choose one' },
                          ...(field.type === 'resourcePicker'
                            ? data.resources.map((r) => ({
                                value: r.id,
                                label: r.resourceId,
                              }))
                            : (field.options ?? [])),
                        ]}
                      />
                      {/* The catalog owner's own words about this field --
                          content the product carries, not console prose. */}
                      {field.help && (
                        <p className="mt-1 text-sm text-muted">{field.help}</p>
                      )}
                    </>
                  ) : (
                    <>
                      <Field
                        label={field.label}
                        value={values[field.key] ?? ''}
                        onChange={(value) =>
                          setValues({ ...values, [field.key]: value })
                        }
                      />
                      {field.help && (
                        <p className="mt-1 text-sm text-muted">{field.help}</p>
                      )}
                    </>
                  )}
                </div>
              ))}

              <Field
                label="Why do you need this?"
                value={justification}
                onChange={setJustification}
              />

              {data.durationMode === 'requesterChoice' && (
                <div>
                  <DurationInput
                    label={t('request.duration')}
                    value={duration}
                    onChange={setDuration}
                  />
                  {data.maxDurationMinutes !== null && (
                    <p className="mt-1 text-sm text-muted">
                      {t('request.duration_up_to', {
                        duration: formatDuration(t, data.maxDurationMinutes),
                      })}
                    </p>
                  )}
                </div>
              )}

              {data.sodWarning != null && (
                <SodWarningNote warning={data.sodWarning} />
              )}

              {replacesGrantId !== null && (
                <Alert tone="info">
                  Replaces your current access. The current grant ends when this one is approved.
                </Alert>
              )}
              {/*
                Deliberately NOT disabled by the warning above. §14 warns at
                request time and refuses at eligibility, with a reason the
                requester can read; a form that greyed this button out would
                tell somebody they may not have something without ever telling
                them why.
              */}
              <Button variant="primary" loading={busy} onClick={submit}>
                Send the request
              </Button>
            </div>
          </Panel>
        )}
      </div>
    </AppShell>
  );
}
