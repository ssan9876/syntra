import { Tabs } from '../../components/Tabs.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { LifecyclePolicyPage } from './LifecyclePolicyPage.js';
import { EmbeddedPage, PageHeader } from './PageHeader.js';
import { ProvisioningSetupPage } from './ProvisioningSetupPage.js';

/**
 * Lifecycle: what provisioning needs before it can run, and the rules a
 * joiner, mover or leaver is handled by.
 *
 * Two links in the Connected systems group, both about how people are
 * provisioned, both opened when something is being set up and not otherwise.
 * The work those settings produce is Employee work, at the top of the rail.
 */
export function LifecyclePage() {
  const t = useConsoleT();
  return (
    <>
      <PageHeader title={t('console.nav.lifecycle')} />
      <Tabs
        label={t('console.nav.lifecycle')}
        tabs={[
          { id: 'setup', label: t('console.nav.provisioning_setup'), content: <EmbeddedPage><ProvisioningSetupPage /></EmbeddedPage> },
          { id: 'policy', label: t('console.nav.lifecycle_policy'), content: <EmbeddedPage><LifecyclePolicyPage /></EmbeddedPage> },
        ]}
      />
    </>
  );
}
