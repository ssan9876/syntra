import { Tabs } from '../../components/Tabs.js';
import { PageHeader } from './PageHeader.js';
import { SettingsSignInTab } from './SettingsSignInTab.js';
import { SettingsSessionsTab } from './SettingsSessionsTab.js';
import { BrandingTab } from './BrandingTab.js';
import { WebhooksTab } from './WebhooksTab.js';
import { SiemTab } from './SiemTab.js';
import { TenantDeletionTab } from './TenantDeletionTab.js';
import { CredentialsTab } from './CredentialsTab.js';
import { SecurityAlertsTab } from './SecurityAlertsTab.js';
import { ChangeControlTab } from './ChangeControlTab.js';
import { BreakGlassTab } from './BreakGlassTab.js';
import { DomainsTab } from './DomainsTab.js';
import { PersonPurgeTab } from './PersonPurgeTab.js';
import { MailTab } from './MailTab.js';
import { ChatTab } from './ChatTab.js';
import { useCan } from '../../session/SessionProvider.js';

/**
 * Settings: how this organization signs in, what it looks like, and where it
 * sends what happens.
 *
 * Three links in the System group, all gated on `tenant.manage`, all
 * configuring the same tenant. Nobody arrives at "Branding" without already
 * being in settings; they arrived at the console's System group and read three
 * labels to work out which one held the thing they wanted. That is a menu
 * doing the job of a page.
 *
 * No summary cards here, deliberately. The other merged destinations lead
 * with figures because they report on a population that changes underneath
 * you. This one reports on a configuration that changes only when somebody
 * changes it, and a card counting "3 webhooks" would be decoration.
 */
export function TenantSettingsPage() {
  const can = useCan();
  return (
    <>
      <PageHeader title="Settings" />
      <Tabs
        label="Settings"
        tabs={[
          { id: 'sign-in', label: 'Sign-in', content: <SettingsSignInTab /> },
          // The tenant-wide revoke lives here rather than on the Accounts
          // page: it acts on the organization, is gated on the same
          // `tenant.manage` as everything else on this page, and a button that
          // signs everyone out does not belong beside a list of individuals.
          { id: 'sessions', label: 'Sessions', content: <SettingsSessionsTab /> },
          // Which domains an address may be in. Every business email typed
          // in, and every address provisioning writes, is checked against it.
          { id: 'domains', label: 'Domains', content: <DomainsTab /> },
          { id: 'data-deletion', label: 'Data deletion', content: <PersonPurgeTab /> },
          { id: 'branding', label: 'Branding', content: <BrandingTab /> },
          { id: 'webhooks', label: 'Webhooks', content: <WebhooksTab /> },
          // Slack and Microsoft Teams: approvals, run reviews and incidents.
          { id: 'chat', label: 'Slack and Teams', content: <ChatTab /> },
          // Every audit event, streamed to a SIEM over HTTPS or syslog.
          { id: 'siem', label: 'SIEM', content: <SiemTab /> },
          // What Syntra signs in with and what it trusts, with expiry and
          // rotation (backlog #34, #67); and who is mailed about security
          // events (backlog #52). The expiry alert mails link here.
          { id: 'credentials', label: 'Credentials', content: <CredentialsTab /> },
          { id: 'security-alerts', label: 'Security alerts', content: <SecurityAlertsTab /> },
          // Outgoing mail and the test send. The transport is the
          // installation's, set in its environment, so `deployment.manage`.
          { id: 'email', label: 'Email', content: <MailTab />, hidden: !can('deployment.manage') },
          // Separation of duties for privileged changes, and emergency access.
          { id: 'change-control', label: 'Change control', content: <ChangeControlTab /> },
          { id: 'break-glass', label: 'Break-glass', content: <BreakGlassTab /> },
          { id: 'offboarding', label: 'Offboarding', content: <TenantDeletionTab /> },
        ]}
      />
    </>
  );
}
