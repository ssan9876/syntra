import { Tabs } from '../../components/Tabs.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { BackupsPage } from './BackupsPage.js';
import { EmbeddedPage, PageHeader } from './PageHeader.js';
import { UpdatesPage } from './UpdatesPage.js';

/**
 * Maintenance: updating the installation, and backing it up.
 *
 * Two links in the System group, both gated on `deployment.manage`, both
 * about the installation every tenant shares. An update checks the last
 * backup before it starts and links to it, so they were already one task
 * split across two pages.
 */
export function MaintenancePage() {
  const t = useConsoleT();
  return (
    <>
      <PageHeader title={t('console.nav.maintenance')} />
      <Tabs
        label={t('console.nav.maintenance')}
        tabs={[
          { id: 'updates', label: t('console.nav.updates'), content: <EmbeddedPage><UpdatesPage /></EmbeddedPage> },
          { id: 'backups', label: t('console.nav.backups'), content: <EmbeddedPage><BackupsPage /></EmbeddedPage> },
        ]}
      />
    </>
  );
}
