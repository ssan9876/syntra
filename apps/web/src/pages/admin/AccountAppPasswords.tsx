import { useCallback } from 'react';
import type { AppPasswordView } from '@syntra/contracts';
import { api } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { AppPasswordsPanel } from '../security/AppPasswordsPanel.js';
import { StepUpAlert } from './StepUpAlert.js';

/**
 * An account's app passwords for LDAP and RADIUS applications: name, created, last used,
 * expiry and **Revoke**. A service account's are made here too; a person makes
 * their own in the portal.
 */
export function AccountAppPasswords({ userId, service }: { userId: string; service: boolean }) {
  const can = useCan();
  const base = `/api/admin/users/${userId}/app-passwords`;
  const load = useCallback(async () => {
    const [listing, apps] = await Promise.all([
      api<{ appPasswords: AppPasswordView[] }>(base),
      api<{ applications: { id: string; name: string; type?: string; status?: string }[] }>('/api/admin/applications'),
    ]);
    return {
      appPasswords: listing.appPasswords,
      applications: apps.applications
        .filter((a) => (a.type === 'ldap' || a.type === 'radius') && (a.status ?? 'active') === 'active')
        .map((a) => ({ id: a.id, name: a.name })),
    };
  }, [base]);
  return (
    <AppPasswordsPanel
      base={base}
      load={load}
      mayManage={can('token.manage')}
      mayCreate={service && can('token.manage')}
      stepUpAlert={(detail) => <StepUpAlert detail={detail} />}
    />
  );
}
