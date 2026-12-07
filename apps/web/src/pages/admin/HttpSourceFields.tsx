import { Alert, Field, Select, Textarea } from '@syntra/ui';
import { useConsoleT } from '../../i18n/console/index.js';

export interface SourceDocumentTemplate {
  key: string;
  name: string;
  document: Record<string, unknown>;
}

/** What a new HTTP API source starts as when no shipped document is picked. */
export const BLANK_SOURCE_DOCUMENT = {
  name: 'HR API',
  version: 1,
  baseUrl: 'https://',
  auth: { type: 'bearer' },
  people: {
    list: { path: '/employees', itemsAt: 'data', paging: { style: 'none' } },
    columns: { employeeId: 'id' },
  },
};

export const formatSourceDocument = (document: unknown) => JSON.stringify(document, null, 2);

/** The document as an object, or null while the text is not one. */
export function parseSourceDocument(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

interface Props {
  isNew: boolean;
  templates: SourceDocumentTemplate[];
  /** The key of the shipped document picked, or `''` for a blank one. */
  template: string;
  onTemplateChange(key: string): void;
  documentText: string;
  onDocumentChange(text: string): void;
  credential: string;
  onCredentialChange(value: string): void;
  errors: Record<string, string>;
}

/**
 * The settings of an HR source read over an HTTP API.
 *
 * The document is the source of truth and the textarea shows all of it. The
 * fields above it edit the few values every administrator has to change
 * (where the API is, and which client the credential belongs to) in the same
 * document, so nobody has to find them in the JSON.
 *
 * The credential is a field of its own and never part of the document.
 */
export function HttpSourceFields({
  isNew,
  templates,
  template,
  onTemplateChange,
  documentText,
  onDocumentChange,
  credential,
  onCredentialChange,
  errors,
}: Props) {
  const t = useConsoleT();
  const document = parseSourceDocument(documentText);
  const auth =
    document !== null && document.auth !== null && typeof document.auth === 'object'
      ? (document.auth as Record<string, unknown>)
      : {};
  const text = (value: unknown) => (typeof value === 'string' ? value : '');

  const setTop = (key: string, value: string) => {
    if (document === null) return;
    onDocumentChange(formatSourceDocument({ ...document, [key]: value }));
  };
  const setAuth = (key: string, value: string) => {
    if (document === null) return;
    onDocumentChange(formatSourceDocument({ ...document, auth: { ...auth, [key]: value } }));
  };

  return (
    <>
      {isNew && (
        <Select
          label={t('hr_source.template')}
          name="template"
          value={template}
          onChange={onTemplateChange}
          options={[
            ...templates.map((entry) => ({ value: entry.key, label: entry.name })),
            { value: '', label: t('hr_source.template_blank') },
          ]}
        />
      )}

      {document !== null && typeof document.notes === 'string' && document.notes !== '' && (
        <div className="sm:col-span-2">
          <Alert tone="info">{document.notes}</Alert>
        </div>
      )}

      <Field
        label={t('hr_source.base_url')}
        name="baseUrl"
        value={text(document?.baseUrl)}
        onChange={(value) => setTop('baseUrl', value)}
        disabled={document === null}
        required
        {...(errors.baseUrl ? { error: errors.baseUrl } : {})}
        className="sm:col-span-2"
      />
      {auth.type === 'oauth2' && (
        <Field
          label={t('hr_source.client_id')}
          name="clientId"
          value={text(auth.clientId)}
          onChange={(value) => setAuth('clientId', value)}
          required
        />
      )}
      {auth.type === 'basic' && auth.credentialAs !== 'username' && (
        <Field
          label={t('hr_source.basic_username')}
          name="basicUsername"
          value={text(auth.username)}
          onChange={(value) => setAuth('username', value)}
          required
        />
      )}
      <Field
        label={isNew ? t('hr_source.credential_new') : t('hr_source.credential_replace')}
        name="credential"
        type="password"
        autoComplete="new-password"
        value={credential}
        onChange={onCredentialChange}
        {...(isNew ? { required: true } : { placeholder: t('hr_source.credential_keep') })}
        {...(errors.credential ? { error: errors.credential } : {})}
      />

      <Textarea
        label={t('hr_source.document')}
        name="document"
        value={documentText}
        onChange={onDocumentChange}
        mono
        rows={18}
        spellCheck={false}
        className="sm:col-span-2"
        {...(document === null
          ? { error: t('hr_source.document_invalid') }
          : errors.document
            ? { error: errors.document }
            : {})}
      />
    </>
  );
}
