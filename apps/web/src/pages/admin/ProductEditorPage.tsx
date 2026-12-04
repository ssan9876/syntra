import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Alert, Button, Field, Panel, Select, Textarea, useToast } from '@syntra/ui';
import { PageHeader } from './PageHeader.js';
import { fieldErrors, useApiResource } from './hooks.js';
import { ApiError, api } from '../../session/api.js';
import { draftKey } from './DraftState.js';
import { useUnsavedGuard } from './useUnsavedGuard.js';
import { useConsoleT } from '../../i18n/console/index.js';
import {
  DurationInput,
  EMPTY_DURATION,
  fromMinutes,
  toMinutes,
  type DurationValue,
} from '../automate/DurationInput.js';

interface Preview {
  matched: number;
  total: number;
  sample: { personId: string; displayName: string }[];
}

interface ProductGrant {
  resourceType: string;
  resourceId: string;
  targetSystemId: string | null;
  optional: boolean;
}

interface Product {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  category: string | null;
  iconUrl: string | null;
  requestInstructions: string | null;
  kind: string;
  audienceCondition: unknown;
  workflowId: string;
  formSchema: unknown;
  durationMode: string;
  defaultDurationMinutes: number | null;
  maxDurationMinutes: number | null;
  ownerPersonId: string | null;
  ownerGroupId: string | null;
  status: string;
  grants: ProductGrant[];
}

export function ProductEditorPage() {
  const { id } = useParams<{ id: string }>();
  const isNew = id === undefined || id === 'new';
  const t = useConsoleT();

  // The workflow list, so `workflowId` is CHOSEN rather than typed. It is
  // required and it is a uuid; before the list route existed there was no way
  // to learn one from the console at all.
  const { data: workflowList } = useApiResource<{ workflows: { id: string; name: string }[] }>(
    '/api/admin/automate/workflows',
  );

  /**
   * THE PRODUCT, not the list.
   *
   * This page fetched `/automate/products` and never read the result. Every
   * field therefore started empty, and `save()` issues a full PUT that
   * requires the whole object -- so renaming a product replaced its
   * description, category, grants, form schema and duration mode with the
   * editor's defaults. A catalog entry could be destroyed by fixing a typo in
   * its name, and nothing on the screen said so.
   */
  const { data: loaded, error } = useApiResource<Product>(
    isNew ? null : `/api/admin/automate/products/${id}`,
  );

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('');
  const [requestInstructions, setRequestInstructions] = useState('');
  const [kind, setKind] = useState('application');
  const [workflowId, setWorkflowId] = useState('');
  const [resourceId, setResourceId] = useState('');
  const [audience, setAudience] = useState('');
  const [durationMode, setDurationMode] = useState('permanent');
  const [defaultDuration, setDefaultDuration] = useState<DurationValue>(EMPTY_DURATION);
  const [maxDuration, setMaxDuration] = useState<DurationValue>(EMPTY_DURATION);
  const [status, setStatus] = useState('draft');

  /**
   * The parts this form does not edit, carried through untouched.
   *
   * `formSchema` is a typed request form with its own editor elsewhere, and
   * the extra grants of a multi-grant product are not representable in the one
   * resource box below. Sending defaults for them is what destroyed them; the
   * honest answer while the form is this small is to send back exactly what
   * arrived.
   */
  const [carried, setCarried] = useState<Pick<
    Product,
    'formSchema' | 'iconUrl' | 'ownerPersonId' | 'ownerGroupId' | 'grants'
  > | null>(null);

  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const toast = useToast();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  // What the boxes hold, and what they held when last loaded or saved.
  const values = {
    name,
    slug,
    description,
    category,
    requestInstructions,
    kind,
    workflowId,
    resourceId,
    audience,
    durationMode,
    defaultDuration,
    maxDuration,
    status,
  };
  const [savedValues, setSavedValues] = useState(() => draftKey(values));
  const dirty = draftKey(values) !== savedValues;
  const unsaved = useUnsavedGuard(dirty);

  useEffect(() => {
    if (!loaded) return;
    const from = {
      name: loaded.name,
      slug: loaded.slug,
      description: loaded.description ?? '',
      category: loaded.category ?? '',
      requestInstructions: loaded.requestInstructions ?? '',
      kind: loaded.kind,
      workflowId: loaded.workflowId,
      resourceId: loaded.grants[0]?.resourceId ?? '',
      audience: loaded.audienceCondition === null ? '' : JSON.stringify(loaded.audienceCondition),
      durationMode: loaded.durationMode,
      defaultDuration: fromMinutes(loaded.defaultDurationMinutes),
      maxDuration: fromMinutes(loaded.maxDurationMinutes),
      status: loaded.status,
    };
    setName(from.name);
    setSlug(from.slug);
    setDescription(from.description);
    setCategory(from.category);
    setRequestInstructions(from.requestInstructions);
    setKind(from.kind);
    setWorkflowId(from.workflowId);
    setResourceId(from.resourceId);
    setAudience(from.audience);
    setDurationMode(from.durationMode);
    setDefaultDuration(from.defaultDuration);
    setMaxDuration(from.maxDuration);
    setStatus(from.status);
    setSavedValues(draftKey(from));
    setCarried({
      formSchema: loaded.formSchema,
      iconUrl: loaded.iconUrl,
      ownerPersonId: loaded.ownerPersonId,
      ownerGroupId: loaded.ownerGroupId,
      grants: loaded.grants,
    });
  }, [loaded]);

  const parsedAudience = (): unknown | null => {
    if (audience.trim() === '') return null;
    return JSON.parse(audience) as unknown;
  };

  const runPreview = async () => {
    setProblem(null);
    try {
      setPreview(
        await api<Preview>('/api/admin/automate/products/audience-preview', {
          method: 'POST',
          body: JSON.stringify({
            audienceCondition: parsedAudience(),
            limit: 10,
          }),
        }),
      );
    } catch (cause) {
      setProblem(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'That audience expression could not be read.',
      );
    }
  };

  const save = async () => {
    setBusy(true);
    setProblem(null);
    setErrors({});
    try {
      const grants =
        carried === null || carried.grants.length === 0
          ? [
              {
                resourceType:
                  kind === 'localGroup'
                    ? 'group'
                    : kind === 'application'
                      ? 'application'
                      : 'entitlement',
                resourceId,
                targetSystemId: null,
                optional: false,
              },
            ]
          : // The grant list as it arrived, with only the resource id this form
            // can edit replaced. A product with three grants had two of them
            // deleted every time somebody saved a name change.
            carried.grants.map((grant, index) =>
              index === 0 ? { ...grant, resourceId } : grant,
            );

      const body = {
        name,
        slug,
        description: description.trim() === '' ? null : description,
        category: category.trim() === '' ? null : category,
        iconUrl: carried?.iconUrl ?? null,
        requestInstructions:
          requestInstructions.trim() === '' ? null : requestInstructions,
        kind,
        grants,
        audienceCondition: parsedAudience(),
        workflowId,
        formSchema: carried?.formSchema ?? [],
        durationMode,
        defaultDurationMinutes: toMinutes(defaultDuration),
        maxDurationMinutes: toMinutes(maxDuration),
        ownerPersonId: carried?.ownerPersonId ?? null,
        ownerGroupId: carried?.ownerGroupId ?? null,
        status,
      };
      await api(
        isNew ? '/api/admin/automate/products' : `/api/admin/automate/products/${id}`,
        { method: isNew ? 'POST' : 'PUT', body: JSON.stringify(body) },
      );
      // Confirmed in passing. `problem` is for what went wrong, and a
      // warning-toned "Saved." read as one.
      setProblem(null);
      setSavedValues(draftKey(values));
      toast({ title: 'Product saved' });
    } catch (cause) {
      setErrors(fieldErrors(cause));
      setProblem(
        cause instanceof ApiError
          ? (cause.problem.detail ?? cause.problem.title)
          : 'Product not saved.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {unsaved.prompt}
      <PageHeader title={isNew ? 'New product' : 'Product'} />
      {error && <Alert tone="danger">{error}</Alert>}
      {problem && <Alert tone="warning">{problem}</Alert>}
      <Panel title="What it is">
        <div className="space-y-4 p-4">
          <Field label="Name" value={name} onChange={setName} error={errors.name} />
          <Field label="Slug" value={slug} onChange={setSlug} error={errors.slug} />
          <Textarea
            label="Description"
            rows={2}
            value={description}
            onChange={setDescription}
          />
          <Field label="Category" value={category} onChange={setCategory} />
          <Textarea
            label="Request instructions"
            rows={3}
            value={requestInstructions}
            onChange={setRequestInstructions}
          />
          <Field
            label="Kind"
            value={kind}
            onChange={setKind}
          />
          <Field
            label="Resource id it grants"
            value={resourceId}
            onChange={setResourceId}
          />
          <Select
            label="Approval workflow"
            value={workflowId}
            onChange={setWorkflowId}
            error={errors.workflowId}
            options={[
              { value: '', label: 'Choose one…' },
              ...(workflowList?.workflows ?? []).map((w) => ({
                value: w.id,
                label: w.name,
              })),
            ]}
          />
        </div>
      </Panel>

      <div className="mt-6">
        <Panel
          title="How long it lasts"
        >
          <div className="space-y-4 p-4">
            <Select
              label="Duration mode"
              value={durationMode}
              onChange={setDurationMode}
              options={[
                { value: 'permanent', label: 'Permanent' },
                { value: 'fixed', label: 'Fixed' },
                // `requesterChoice`, the value `durationMode` in
                // `@syntra/contracts` actually names. It read `requested`,
                // which the enum refuses -- so choosing this option made every
                // later save of that product 400, and the reader saw only the
                // form's generic banner.
                { value: 'requesterChoice', label: 'Chosen by the requester' },
              ]}
            />
            <DurationInput
              label={t('products.default_duration')}
              value={defaultDuration}
              onChange={setDefaultDuration}
              error={errors.defaultDurationMinutes}
            />
            <DurationInput
              label={t('products.max_duration')}
              value={maxDuration}
              onChange={setMaxDuration}
              error={errors.maxDurationMinutes}
            />
            <Select
              label="Status"
              value={status}
              onChange={setStatus}
              options={[
                { value: 'draft', label: 'Draft' },
                { value: 'active', label: 'Active' },
                { value: 'retired', label: 'Retired' },
              ]}
            />
          </div>
        </Panel>
      </div>

      <div className="mt-6">
        <Panel title="Who can see it">
          <div className="space-y-3 p-4">
            <Field
              label="Audience condition (JSON)"
              value={audience}
              onChange={setAudience}
              error={errors.audienceCondition}
              // The syntax goes in the control, where somebody about to type
              // is already looking, instead of in a sentence above it.
              placeholder='{ "all": [] }'
              warning={
                // The one genuinely dangerous state, and it is a state: an
                // empty condition publishes nothing, which looks identical to
                // a saved product that simply nobody has requested yet.
                audience.trim() === ''
                  ? 'Empty: nobody can see this product.'
                  : undefined
              }
            />
            <Button onClick={runPreview}>Show me who</Button>
            {preview && (
              // The direct analogue of Provision's business-rule impact
              // preview: an audience whose blast radius is only visible after
              // saving is an audience that gets saved and then discovered.
              <Alert tone={preview.matched === 0 ? 'warning' : 'info'}>
                Visible to {preview.matched} of {preview.total} people
                {preview.sample.length > 0 &&
                  `: ${preview.sample.map((s) => s.displayName).join(', ')}`}
              </Alert>
            )}
          </div>
        </Panel>
      </div>

      <div className="mt-6">
        <Button variant="primary" loading={busy} onClick={save}>
          Save
        </Button>
      </div>
    </>
  );
}
