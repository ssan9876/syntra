import { useEffect, useState } from 'react';
import { Alert, Button, Check, Field, Select, Textarea } from '@syntra/ui';
import { useConsoleT } from '../../i18n/console/index.js';
import { api } from '../../session/api.js';
import { useApiResource } from './hooks.js';
import { ConnectorBuilder } from './connector-builder/ConnectorBuilder.js';
import { blankDocument } from './connector-builder/doc-path.js';
import { ENTRA_CORRELATION_FIELDS, credentialLabel, parseDocument } from './target-form.js';

/**
 * Configuring the native Microsoft Entra ID connector.
 *
 * Three identifiers and one secret. The tenant and client ids are ordinary
 * configuration (they appear in exports); the client secret goes to the
 * vault and is never shown again. The correlation field is where the
 * connector records which ProvisionAction created a user -- it is written
 * once, on create, and is what makes a retried create find the object the
 * first attempt made instead of making a second one.
 */
export function EntraConnectorFields({
  isNew,
  tenantId,
  clientId,
  credential,
  correlationField,
  userPrincipalDomain,
  onTenantIdChange,
  onClientIdChange,
  onCredentialChange,
  onCorrelationFieldChange,
  onUserPrincipalDomainChange,
  requireDirectMembership = false,
  onRequireDirectMembershipChange = () => {},
  mark,
}: {
  isNew: boolean;
  tenantId: string;
  clientId: string;
  credential: string;
  correlationField: string;
  userPrincipalDomain: string;
  onTenantIdChange(value: string): void;
  onClientIdChange(value: string): void;
  onCredentialChange(value: string): void;
  onCorrelationFieldChange(value: string): void;
  onUserPrincipalDomainChange(value: string): void;
  requireDirectMembership?: boolean;
  onRequireDirectMembershipChange?(value: boolean): void;
  mark(field: string): { error?: string };
}) {
  const t = useConsoleT();
  return (
    <>
      <Field
        label="Directory (tenant) ID"
        name="tenantId"
        value={tenantId}
        onChange={onTenantIdChange}
        autoComplete="off"
        // What it accepts, in the box: the id or a verified domain. A domain
        // is what lets a correlation key without one be completed.
        placeholder="Directory ID or contoso.onmicrosoft.com"
        {...mark('tenantId')}
      />
      <Field
        label="Application (client) ID"
        name="clientId"
        value={clientId}
        onChange={onClientIdChange}
        autoComplete="off"
        {...mark('clientId')}
      />
      <Field
        label="User principal name domain"
        value={userPrincipalDomain}
        onChange={onUserPrincipalDomainChange}
        autoComplete="off"
        placeholder="contoso.com"
        {...mark('userPrincipalDomain')}
      />
      <Field
        label="Application client secret"
        name="bindPassword"
        type="password"
        autoComplete="new-password"
        value={credential}
        onChange={onCredentialChange}
        // Blank on an edit keeps the vaulted secret; typing one rotates it.
        // Said in the box, where somebody about to type is looking.
        placeholder={isNew ? undefined : 'Leave blank to keep the stored secret'}
        {...mark('bindPassword')}
      />
      <Select
        label="Correlation field"
        name="correlationField"
        value={correlationField}
        onChange={onCorrelationFieldChange}
        options={ENTRA_CORRELATION_FIELDS.map((value) => ({ value, label: value }))}
        {...mark('correlationField')}
      />
      {/* Facts about the connector, labelled as facts rather than written
          as a paragraph: the permissions are what somebody copies into the
          app registration, and the group scope is a limit no setting on
          this form changes. */}
      <dl className="grid gap-x-6 gap-y-3 text-sm sm:col-span-2 sm:grid-cols-2">
        <div>
          <dt className="text-muted">Graph application permissions (admin consent)</dt>
          <dd className="mt-0.5 text-ink">
            <code>User.ReadWrite.All</code>, <code>GroupMember.ReadWrite.All</code>,{' '}
            <code>Group.Read.All</code>
          </dd>
        </div>
        <div>
          <dt className="text-muted">Group memberships managed</dt>
          <dd className="mt-0.5 text-ink">
            Direct, in assigned security groups. Role-assignable groups also need{' '}
            <code>RoleManagement.ReadWrite.Directory</code>.
          </dd>
        </div>
      </dl>
      <Check
        className="sm:col-span-2"
        name="requireDirectMembership"
        checked={requireDirectMembership}
        onChange={onRequireDirectMembershipChange}
        label={
          <>
            {t('entra.require_direct')}
            <span className="block text-sm font-normal text-muted">{t('entra.require_direct_hint')}</span>
          </>
        }
      />
    </>
  );
}

/**
 * Configuring a REST API target.
 *
 * The shape of this form is the whole design decision. A connector document
 * is a hundred lines of JSON, and a screen that opened with an empty textarea
 * and a link to the documentation would be a screen that needs a manual to
 * use — which means it is the wrong screen. So the first control is a PICKER:
 * an administrator connecting Entra ID chooses Entra ID, and the document is
 * filled in for them, already correct.
 *
 * The textarea is still there, below, because a declarative connector whose
 * documents cannot be edited is a fixed integration wearing a general-purpose
 * name. It is just not the thing you meet first.
 */
export function HttpConnectorFields({
  isNew,
  documentKey,
  documentJson,
  documentError,
  credential,
  entraTenantId,
  entraClientId,
  onPick,
  onDocumentChange,
  onCredentialChange,
  onEntraTenantIdChange,
  onEntraClientIdChange,
}: {
  isNew: boolean;
  documentKey: string;
  documentJson: string;
  /** Schema errors the API found in the document, one per line. */
  documentError?: string | undefined;
  credential: string;
  entraTenantId: string;
  entraClientId: string;
  onPick(key: string, document: Record<string, unknown>): void;
  onDocumentChange(value: string): void;
  onCredentialChange(value: string): void;
  onEntraTenantIdChange(value: string): void;
  onEntraClientIdChange(value: string): void;
}) {
  const { data } = useApiResource<{
    documents: { key: string; name: string; document: Record<string, unknown> }[];
  }>('/api/admin/targets/connector-documents');
  // Open on the form for a hand-made application, closed for a shipped one
  // whose document is already right.
  const [view, setView] = useState<'closed' | 'form' | 'json'>(documentKey === 'custom' ? 'form' : 'closed');
  const [problems, setProblems] = useState<Record<string, string>>({});

  const documents = data?.documents ?? [];
  const parsed = parseDocument(documentJson);
  const unreadable = documentJson.trim() !== '' && parsed === null;
  const isEntra = documentKey === 'entra-id' || parsed?.name === 'Microsoft Entra ID';
  const isSnipeIt = documentKey === 'snipe-it' || parsed?.name === 'Snipe-IT';
  const isMattermost = documentKey === 'mattermost' || parsed?.name === 'Mattermost';
  // A shipped self-hosted document (Snipe-IT, Mattermost) cannot know the
  // instance's host, and a placeholder left in place fails only at the first
  // connection test.
  const hostPlaceholder =
    typeof parsed?.baseUrl === 'string' && parsed.baseUrl.includes('{instance}');
  // The shipped Google Workspace document cannot know the domain's admin.
  const subjectPlaceholder =
    (parsed?.auth as { subject?: unknown } | undefined)?.subject === '{adminEmail}';

  // Checked against the connector's own schema while the document is open,
  // so each problem shows beside its field before Save.
  useEffect(() => {
    if (view === 'closed' || parsed === null) return;
    const timer = setTimeout(() => {
      api<{ errors: { path: string; message: string }[] }>('/api/admin/targets/connector-documents/validate', {
        method: 'POST',
        body: JSON.stringify({ document: parsed }),
      })
        .then(({ errors }) => {
          const byPath: Record<string, string> = {};
          for (const e of errors) byPath[e.path] ??= e.message;
          setProblems(byPath);
        })
        .catch(() => setProblems({}));
    }, 400);
    return () => clearTimeout(timer);
    // `parsed` is derived from `documentJson` on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentJson, view]);

  return (
    <div className="sm:col-span-2 space-y-4">
      <div>
        <span className="font-medium text-ink">System</span>
        <div className="mt-2 flex flex-wrap gap-2">
          {documents.map((entry) => (
            <Button
              key={entry.key}
              type="button"
              variant={documentKey === entry.key ? 'primary' : 'secondary'}
              onClick={() => onPick(entry.key, entry.document)}
            >
              {entry.name}
            </Button>
          ))}
          <Button
            type="button"
            variant={documentKey === 'custom' ? 'primary' : 'secondary'}
            onClick={() => {
              onPick('custom', blankDocument());
              setView('form');
            }}
          >
            Another application
          </Button>
        </div>
      </div>

      {isEntra && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Directory (tenant) ID"
            name="entraTenantId"
            value={entraTenantId}
            onChange={onEntraTenantIdChange}
            autoComplete="off"
          />
          <Field
            label="Application (client) ID"
            name="entraClientId"
            value={entraClientId}
            onChange={onEntraClientIdChange}
            autoComplete="off"
          />
        </div>
      )}

      <Field
        label={
          isEntra
            ? 'Application client secret'
            : isSnipeIt
              ? 'Personal API key'
              : isMattermost
                ? 'Personal access token'
                : credentialLabel(parsed)
        }
        name="bindPassword"
        type="password"
        autoComplete="new-password"
        value={credential}
        onChange={onCredentialChange}
        placeholder={isNew ? undefined : 'Leave blank to keep the stored secret'}
      />

      {hostPlaceholder && (
        <Alert tone="warning">
          Replace <code>{'{instance}'}</code> in <code>baseUrl</code> with your{' '}
          {typeof parsed?.name === 'string' ? parsed.name : 'server'} host.
        </Alert>
      )}

      {subjectPlaceholder && (
        <Alert tone="warning">
          Replace <code>{'{adminEmail}'}</code> in <code>auth.subject</code> with a Google Workspace admin.
        </Alert>
      )}

      <div className="space-y-2">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Connector">
          <Button
            type="button"
            variant={view === 'form' ? 'primary' : 'ghost'}
            aria-pressed={view === 'form'}
            disabled={unreadable}
            onClick={() => {
              if (documentJson.trim() === '') onPick('custom', blankDocument());
              setView(view === 'form' ? 'closed' : 'form');
            }}
          >
            Configure connector
          </Button>
          <Button
            type="button"
            variant={view === 'json' ? 'primary' : 'ghost'}
            aria-pressed={view === 'json'}
            onClick={() => setView(view === 'json' ? 'closed' : 'json')}
          >
            Edit as JSON
          </Button>
        </div>
        {view === 'form' && parsed !== null && (
          <ConnectorBuilder
            document={parsed}
            errors={problems}
            onChange={(next) => onDocumentChange(JSON.stringify(next, null, 2))}
          />
        )}
        {view === 'json' && (
          <Textarea
            label="Connector document"
            name="document"
            mono
            value={documentJson}
            onChange={onDocumentChange}
            spellCheck={false}
            rows={20}
            error={unreadable ? 'That is not valid JSON.' : documentError}
          />
        )}
        {view !== 'json' && unreadable && (
          <Alert tone="danger">The connector document is not valid JSON.</Alert>
        )}
        {view === 'closed' && !unreadable && documentError && (
          <Alert tone="danger" title="Connector document not valid">
            <span className="whitespace-pre-line">{documentError}</span>
          </Alert>
        )}
      </div>
    </div>
  );
}
