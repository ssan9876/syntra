import { useEffect, useState } from 'react';
import { Alert, Button, Check, Empty, Field, Identifier, Panel, Select, SkeletonRows, Table, useToast } from '@syntra/ui';
import type { RadiusClientSecretResponse, RadiusConfigResponse } from '@syntra/contracts';
import { ApiError, api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { useLocale } from '../../i18n/LocaleProvider.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { formFieldErrors } from './RecordPanel.js';

const ATTRIBUTES = ['Class', 'Filter-Id', 'Session-Timeout', 'Idle-Timeout'] as const;
type AttributeName = (typeof ATTRIBUTES)[number];
const GROUP_ATTRIBUTES: readonly AttributeName[] = ['Class', 'Filter-Id'];
type Row = { attribute: AttributeName; value: string; groupId: string };

/**
 * A RADIUS application: whether the primary password and an authenticator
 * code are part of signing in, the attributes an Access-Accept carries, and
 * the clients (NAS) allowed to ask, each with its own shared secret.
 */
export function ApplicationRadius({ applicationId }: { applicationId: string }) {
  const t = useConsoleT();
  const can = useCan();
  const toast = useToast();
  const { format } = useLocale();
  const mayManage = can('access.manage');
  const base = `/api/admin/applications/${applicationId}/radius`;
  const [config, setConfig] = useState<RadiusConfigResponse | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [primary, setPrimary] = useState(false);
  const [totp, setTotp] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string }[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [clientName, setClientName] = useState('');
  const [clientAddress, setClientAddress] = useState('');
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});
  const [clientProblem, setClientProblem] = useState<string | null>(null);
  const [shown, setShown] = useState<RadiusClientSecretResponse | null>(null);

  const adopt = (c: RadiusConfigResponse) => {
    setConfig(c);
    setPrimary(c.primaryPasswordAllowed);
    setTotp(c.totpRequired);
    setRows(c.replyAttributes.map((a) => ({ attribute: a.attribute, value: a.value, groupId: a.groupId ?? '' })));
  };

  const reload = () =>
    api<RadiusConfigResponse>(base).then(adopt, (cause: unknown) => {
      if (cause instanceof ApiError && cause.problem.status === 404) setConfig(null);
      else setLoadFailed(true);
    });

  useEffect(() => {
    void reload();
    api<{ groups: { id: string; name: string }[] }>('/api/admin/groups').then(
      (result) => setGroups(result.groups),
      () => setGroups([]),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applicationId]);

  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      const body = {
        primaryPasswordAllowed: primary,
        totpRequired: totp,
        replyAttributes: rows
          .filter((r) => r.value.trim())
          .map((r) => ({ attribute: r.attribute, value: r.value.trim(), groupId: GROUP_ATTRIBUTES.includes(r.attribute) && r.groupId ? r.groupId : null })),
      };
      adopt(await api<RadiusConfigResponse>(base, { method: 'PUT', body: JSON.stringify(body) }));
      toast({ tone: 'success', title: t('radius.saved') });
    } catch (cause) {
      setProblem(problemMessage(cause, t('radius.not_saved')));
    } finally {
      setBusy(false);
    }
  }

  async function addClient() {
    setClientErrors({});
    setClientProblem(null);
    try {
      const made = await api<RadiusClientSecretResponse>(`${base}/clients`, {
        method: 'POST',
        body: JSON.stringify({ name: clientName.trim(), address: clientAddress.trim() }),
      });
      setShown(made);
      setClientName('');
      setClientAddress('');
      toast({ tone: 'success', title: t('radius.client_added', { name: made.client.name }) });
      await reload();
    } catch (cause) {
      const marked = formFieldErrors(cause);
      if (Object.keys(marked).length > 0) setClientErrors(marked);
      setClientProblem(problemMessage(cause, t('radius.client_not_added')));
    }
  }

  async function replaceSecret(client: { id: string; name: string }) {
    try {
      setShown(await api<RadiusClientSecretResponse>(`${base}/clients/${client.id}/secret`, { method: 'POST', body: '{}' }));
      toast({ tone: 'success', title: t('radius.secret_replaced', { name: client.name }) });
      await reload();
    } catch (cause) {
      toast({ tone: 'danger', title: problemMessage(cause, t('radius.secret_not_replaced', { name: client.name })) });
    }
  }

  async function removeClient(client: { id: string; name: string }) {
    try {
      await api(`${base}/clients/${client.id}`, { method: 'DELETE' });
      if (shown?.client.id === client.id) setShown(null);
      toast({ tone: 'success', title: t('radius.client_removed', { name: client.name }) });
      await reload();
    } catch (cause) {
      toast({ tone: 'danger', title: problemMessage(cause, t('radius.client_not_removed', { name: client.name })) });
    }
  }

  if (loadFailed) return <Panel title={t('radius.title')}><Alert tone="danger">{t('radius.load_failed')}</Alert></Panel>;
  if (config === undefined) return <Panel title={t('radius.title')}><SkeletonRows rows={3} /></Panel>;

  return (
    <>
      <Panel title={t('radius.title')} bodyClassName="p-4 space-y-4">
        {problem && <Alert tone="danger">{problem}</Alert>}
        {config === null && <Alert tone="info">{t('radius.not_configured')}</Alert>}

        <Check
          name="primaryPasswordAllowed"
          checked={primary}
          onChange={setPrimary}
          disabled={!mayManage}
          label={t('radius.primary_password')}
          warning={primary ? t('radius.primary_password_on') : undefined}
        />
        <div>
          <Check name="totpRequired" checked={totp} onChange={setTotp} disabled={!mayManage} label={t('radius.totp_required')} />
          {totp && <p className="ml-6.5 mt-0.5 text-sm text-muted">{t('radius.totp_required_on')}</p>}
        </div>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-ink">{t('radius.reply_attributes')}</legend>
          {rows.map((row, index) => (
            <div key={index} className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
              <Select
                name={`attribute-${index}`}
                label={t('radius.col_attribute')}
                value={row.attribute}
                disabled={!mayManage}
                onChange={(attribute) => setRows((current) => current.map((r, i) => (i === index ? { ...r, attribute: attribute as AttributeName } : r)))}
                options={ATTRIBUTES.map((a) => ({ value: a, label: a }))}
              />
              <Field
                name={`value-${index}`}
                label={t('radius.col_value')}
                value={row.value}
                readOnly={!mayManage}
                onChange={(value) => setRows((current) => current.map((r, i) => (i === index ? { ...r, value } : r)))}
              />
              <Select
                name={`group-${index}`}
                label={t('radius.col_group')}
                value={GROUP_ATTRIBUTES.includes(row.attribute) ? row.groupId : ''}
                disabled={!mayManage || !GROUP_ATTRIBUTES.includes(row.attribute)}
                onChange={(groupId) => setRows((current) => current.map((r, i) => (i === index ? { ...r, groupId } : r)))}
                options={[{ value: '', label: t('radius.everyone') }, ...groups.map((g) => ({ value: g.id, label: g.name }))]}
              />
              {mayManage && (
                <Button variant="ghost" size="sm" onClick={() => setRows((current) => current.filter((_, i) => i !== index))}>
                  {t('radius.remove_attribute', { attribute: row.attribute })}
                </Button>
              )}
            </div>
          ))}
          {mayManage && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setRows((current) => [...current, { attribute: 'Class', value: '', groupId: '' }])}
            >
              {t('radius.add_attribute')}
            </Button>
          )}
        </fieldset>

        {mayManage && (
          <Button variant="primary" loading={busy} onClick={() => void save()}>
            {t('radius.save')}
          </Button>
        )}
      </Panel>

      <Panel title={t('radius.clients_title')} bodyClassName="p-4 space-y-4">
        <p className="text-sm text-muted">{t('radius.user_name_hint')}</p>
        {shown && (
          <div className="space-y-3">
            <Alert tone="warning" title={t('radius.secret_title', { name: shown.client.name })}>
              {t('radius.secret_shown_once')}
            </Alert>
            <Identifier value={shown.secret} />
            <Button size="sm" variant="secondary" onClick={() => setShown(null)}>
              {t('radius.done')}
            </Button>
          </div>
        )}
        {(config?.clients.length ?? 0) === 0 && <Empty title={t('radius.clients_empty')} />}
        {config && config.clients.length > 0 && (
          <Table tight label={t('radius.clients_title')}>
            <thead>
              <tr>
                <th scope="col">{t('radius.col_name')}</th>
                <th scope="col">{t('radius.col_address')}</th>
                <th scope="col">{t('radius.col_secret_set')}</th>
                {mayManage && <th scope="col" />}
              </tr>
            </thead>
            <tbody>
              {config.clients.map((client) => (
                <tr key={client.id}>
                  <td>{client.name}</td>
                  <td>
                    <Identifier value={client.address} />
                  </td>
                  <td className="whitespace-nowrap">{format.dateTime(client.secretSetAt)}</td>
                  {mayManage && (
                    <td className="whitespace-nowrap text-right">
                      <Button size="sm" variant="ghost" onClick={() => void replaceSecret(client)}>
                        {t('radius.replace_secret')}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => void removeClient(client)}>
                        {t('radius.remove_client')}
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {mayManage && (
          <div className="space-y-2">
            {clientProblem && <Alert tone="danger">{clientProblem}</Alert>}
            <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <Field name="name" label={t('radius.col_name')} value={clientName} onChange={setClientName} error={clientErrors.name} />
              <Field
                name="address"
                label={t('radius.client_address')}
                value={clientAddress}
                onChange={setClientAddress}
                error={clientErrors.address}
                placeholder="192.0.2.10/32"
              />
              <Button variant="secondary" onClick={() => void addClient()} disabled={!clientName.trim() || !clientAddress.trim()}>
                {t('radius.add_client')}
              </Button>
            </div>
          </div>
        )}
      </Panel>
    </>
  );
}
