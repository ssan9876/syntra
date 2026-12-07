import { lazy, Suspense, type ComponentType } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from '../../components/AppShell.js';
import { AdminNav } from './AdminNav.js';
import { CommandPalette } from './CommandPalette.js';
import { BreakGlassBanner } from './BreakGlassBanner.js';
import { RestoreHoldBanner } from './RestoreHoldBanner.js';
import { AttentionBanner } from './AttentionBanner.js';
import { HeldChangePrompt } from './HeldChangePrompt.js';
import { useConsoleT } from '../../i18n/console/index.js';
import { RouteBoundary } from '../../components/RouteBoundary.js';
import { KeyedByParams } from '../../components/KeyedByParams.js';

/**
 * Every console page is its own chunk.
 *
 * The console used to be one lazy chunk holding all forty-odd pages, which
 * reached 589 kB minified: opening the users list downloaded the governance
 * campaign editor, the rule editor and everything else with it. Each page now
 * loads when its route is first visited. The shell and navigation stay in the
 * console chunk, so the frame is on screen while a page arrives.
 */
function page<K extends string>(
  load: () => Promise<Record<K, ComponentType>>,
  name: K,
) {
  return lazy(() => load().then((module) => ({ default: module[name] })));
}

const UsersPage = page(() => import('./UsersPage.js'), 'UsersPage');
const GroupsPage = page(() => import('./GroupsPage.js'), 'GroupsPage');
const OrgUnitsPage = page(() => import('./OrgUnitsPage.js'), 'OrgUnitsPage');
const OrgUnitDetailPage = page(() => import('./OrgUnitDetailPage.js'), 'OrgUnitDetailPage');
const GroupDetailPage = page(() => import('./GroupDetailPage.js'), 'GroupDetailPage');
const OnboardPersonPage = page(() => import('./OnboardPersonPage.js'), 'OnboardPersonPage');
const PersonDetailPage = page(() => import('./PersonDetailPage.js'), 'PersonDetailPage');
const ActivityPage = page(() => import('./ActivityPage.js'), 'ActivityPage');
const OperationsPage = page(() => import('./OperationsPage.js'), 'OperationsPage');
const MaintenancePage = page(() => import('./MaintenancePage.js'), 'MaintenancePage');
const SourcesPage = page(() => import('./SourcesPage.js'), 'SourcesPage');
const PersonSourceDetailPage = page(() => import('./PersonSourceDetailPage.js'), 'PersonSourceDetailPage');
const PersonImportRunDetailPage = page(() => import('./PersonImportRunDetailPage.js'), 'PersonImportRunDetailPage');
const SourceDetailPage = page(() => import('./SourceDetailPage.js'), 'SourceDetailPage');
const SyncRunDetailPage = page(() => import('./SyncRunDetailPage.js'), 'SyncRunDetailPage');
const ApplicationsPage = page(() => import('./ApplicationsPage.js'), 'ApplicationsPage');
const ApplicationDetailPage = page(() => import('./ApplicationDetailPage.js'), 'ApplicationDetailPage');
const SshCaPage = page(() => import('./SshCaPage.js'), 'SshCaPage');
const PoliciesPage = page(() => import('./PoliciesPage.js'), 'PoliciesPage');
const UpstreamsPage = page(() => import('./UpstreamsPage.js'), 'UpstreamsPage');
const UpstreamDetailPage = page(() => import('./UpstreamDetailPage.js'), 'UpstreamDetailPage');
const WindowsSignInPage = page(() => import('./WindowsSignInPage.js'), 'WindowsSignInPage');
const RolesPage = page(() => import('./RolesPage.js'), 'RolesPage');
const TenantSettingsPage = page(() => import('./TenantSettingsPage.js'), 'TenantSettingsPage');
const TargetsPage = page(() => import('./TargetsPage.js'), 'TargetsPage');
const TargetDetailPage = page(() => import('./TargetDetailPage.js'), 'TargetDetailPage');
const AccountProfilePage = page(() => import('./AccountProfilePage.js'), 'AccountProfilePage');
const AccountDetailPage = page(() => import('./AccountDetailPage.js'), 'AccountDetailPage');
const UnlinkedAccountsPage = page(() => import('./UnlinkedAccountsPage.js'), 'UnlinkedAccountsPage');
const BusinessRulesPage = page(() => import('./BusinessRulesPage.js'), 'BusinessRulesPage');
const ProvisionRunsPage = page(() => import('./ProvisionRunsPage.js'), 'ProvisionRunsPage');
const ProvisionRunDetailPage = page(() => import('./ProvisionRunDetailPage.js'), 'ProvisionRunDetailPage');
const PersonAccessPage = page(() => import('./PersonAccessPage.js'), 'PersonAccessPage');
const RequestsPage = page(() => import('./RequestsPage.js'), 'RequestsPage');
const ProductEditorPage = page(() => import('./ProductEditorPage.js'), 'ProductEditorPage');
const RequestDetailAdminPage = page(() => import('./RequestDetailAdminPage.js'), 'RequestDetailAdminPage');
const SweepDetailPage = page(() => import('./SweepDetailPage.js'), 'SweepDetailPage');
const GovernPage = page(() => import('./GovernPage.js'), 'GovernPage');
const GovernSnapshotDetailPage = page(() => import('./GovernSnapshotDetailPage.js'), 'GovernSnapshotDetailPage');
const GovernCampaignNewPage = page(() => import('./GovernCampaignNewPage.js'), 'GovernCampaignNewPage');
const GovernCampaignDetailPage = page(() => import('./GovernCampaignDetailPage.js'), 'GovernCampaignDetailPage');
const GovernBatchPage = page(() => import('./GovernBatchPage.js'), 'GovernBatchPage');
const ReportsPage = page(() => import('./ReportsPage.js'), 'ReportsPage');
const ReportResultPage = page(() => import('./ReportResultPage.js'), 'ReportResultPage');
const LifecyclePage = page(() => import('./LifecyclePage.js'), 'LifecyclePage');
const EmployeeWorkPage = page(() => import('./EmployeeWorkPage.js'), 'EmployeeWorkPage');
const GuidedOnboardingPage = page(() => import('./GuidedOnboardingPage.js'), 'GuidedOnboardingPage');
const LifecycleOperationPage = page(() => import('./LifecycleOperationPage.js'), 'LifecycleOperationPage');
const LifecycleSimulationPage = page(() => import('./LifecycleSimulationPage.js'), 'LifecycleSimulationPage');
const PrivacyPage = page(() => import('./PrivacyPage.js'), 'PrivacyPage');
const PrivacyCasePage = page(() => import('./PrivacyCasePage.js'), 'PrivacyCasePage');
const DashboardPage = page(() => import('./DashboardPage.js'), 'DashboardPage');

/** Quiet, like the boot screen: most pages arrive before it is noticed. */
function PageLoading() {
  const t = useConsoleT();
  return (
    <div className="py-8" role="status">
      <span className="sr-only">{t('console.loading_page')}</span>
      <div className="skeleton h-2 w-32 rounded-full" />
    </div>
  );
}

export function AdminApp() {
  return (
    <AppShell sidebar={<AdminNav />} tools={<CommandPalette />}>
      {/* No cap here. The shell caps and centres the rail and the content
          together at `--shell-max`; a second cap on this container would win
          over the outer one and silently undo it, which is how the console
          ended up narrow and hugging its rail on a wide monitor. */}
      <div className="w-full">
          {/* Above every page: emergency access nobody can miss, work held
              for a person's decision, and the reason prompt every held
              privileged change goes through. */}
          <RestoreHoldBanner />
          <BreakGlassBanner />
          <AttentionBanner />
          <HeldChangePrompt />
          {/* Inside the shell, so a page that fails keeps the rail and the
              header, and a link out of it still works. */}
          <RouteBoundary>
          <Suspense fallback={<PageLoading />}>
          <Routes>
            <Route index element={<DashboardPage />} />
            <Route path="users" element={<UsersPage />} />
            {/* Declared before `users/:id` so a reader meets the static path
                first. React Router ranks static segments above dynamic ones on
                its own, but a file that relies on that being remembered is one
                that breaks the day somebody reorders it. */}
            <Route path="users/unlinked" element={<UnlinkedAccountsPage />} />
            {/* One account, on its own screen. Every control that used to sit
                on a row of the accounts table lives here now, along with that
                account's own slice of the audit log. */}
            <Route path="users/:id" element={<KeyedByParams><AccountDetailPage /></KeyedByParams>} />
            <Route path="groups" element={<GroupsPage />} />
            {/* One group, with its membership. The list is a list again. */}
            <Route path="groups/:id" element={<KeyedByParams><GroupDetailPage /></KeyedByParams>} />
            <Route path="org-units" element={<OrgUnitsPage />} />
            {/* A node in a tree is a row, and a row opens a record: the unit,
                who is sitting in it, and what is beneath it. */}
            <Route path="org-units/:id" element={<KeyedByParams><OrgUnitDetailPage /></KeyedByParams>} />
            {/* People, accounts and import are tabs of Users now. The old
                paths are kept as redirects rather than deleted: they are in
                bookmarks, in tickets, and in the `to=` of links on pages that
                have not been touched yet, and a 404 for each of those is a
                worse answer than the screen they meant. */}
            <Route path="people" element={<Navigate to="/admin/users?tab=people" replace />} />
            <Route path="import" element={<Navigate to="/admin/users?tab=import" replace />} />
            {/* Listed before the parametric route for readability, as
                sources/new is. React Router ranks the static segment above the
                dynamic one regardless, so "new" is never read as an id. */}
            <Route path="people/new" element={<GuidedOnboardingPage />} />
            <Route path="people/new/manual" element={<OnboardPersonPage />} />
            <Route path="people/:id" element={<KeyedByParams><PersonDetailPage /></KeyedByParams>} />
            {/* After the person, so the more specific path is reached rather
                than shadowed by the less specific one. */}
            <Route path="people/:id/access" element={<KeyedByParams><PersonAccessPage /></KeyedByParams>} />
            <Route path="employee-work" element={<EmployeeWorkPage />} />
            <Route path="lifecycle-operations/:id" element={<KeyedByParams><LifecycleOperationPage /></KeyedByParams>} />
            <Route path="lifecycle-simulation" element={<LifecycleSimulationPage />} />
            {/* The setup checklist and the policy are tabs of Lifecycle. The old
                paths redirect: both are in the docs and in bookmarks. */}
            <Route path="lifecycle" element={<LifecyclePage />} />
            <Route path="lifecycle-policy" element={<Navigate to="/admin/lifecycle?tab=policy" replace />} />
            <Route path="provisioning-setup" element={<Navigate to="/admin/lifecycle?tab=setup" replace />} />
            <Route path="sources" element={<SourcesPage />} />
            {/* Before the parametric route, so "new" is a page rather than an
                id that will 404 on its way to the editor. */}
            <Route path="sources/new" element={<SourceDetailPage />} />
            <Route path="person-sources/new" element={<PersonSourceDetailPage />} />
            <Route path="person-sources/:id" element={<KeyedByParams><PersonSourceDetailPage /></KeyedByParams>} />
            <Route
              path="person-import-runs/:id"
              element={<KeyedByParams><PersonImportRunDetailPage /></KeyedByParams>}
            />
            <Route path="sources/:id" element={<KeyedByParams><SourceDetailPage /></KeyedByParams>} />
            {/* Runs are a tab of Sources now — a run is a source's history,
                not a peer of it. Redirected rather than dropped: the path is
                in bookmarks and in links from run detail pages. */}
            <Route path="sync-runs" element={<Navigate to="/admin/sources?tab=runs" replace />} />
            <Route path="sync-runs/:id" element={<KeyedByParams><SyncRunDetailPage /></KeyedByParams>} />
            <Route path="targets" element={<TargetsPage />} />
            {/* React Router ranks a static segment above a dynamic one however
                they are ordered, so "new" is never captured as an id. Listed
                first for readability, exactly as sources/new is. */}
            <Route path="targets/new" element={<TargetDetailPage />} />
            <Route path="targets/:id" element={<KeyedByParams><TargetDetailPage /></KeyedByParams>} />
            <Route path="targets/:id/profile" element={<KeyedByParams><AccountProfilePage /></KeyedByParams>} />
            <Route path="targets/:id/rules" element={<KeyedByParams><BusinessRulesPage /></KeyedByParams>} />
            <Route path="targets/:id/runs" element={<KeyedByParams><ProvisionRunsPage /></KeyedByParams>} />
            <Route
              path="targets/:id/runs/:runId"
              element={<KeyedByParams><ProvisionRunDetailPage /></KeyedByParams>}
            />
            {/* One destination for the whole request pipeline. The five old
                paths redirect: they are linked from approval emails, which
                outlive any navigation change. */}
            <Route path="requests" element={<RequestsPage />} />
            <Route path="automate/products" element={<Navigate to="/admin/requests?tab=catalog" replace />} />
            {/* Before the parametric route, so "new" is a page rather than an
                id that will 404 on its way to the editor. */}
            <Route path="automate/products/new" element={<ProductEditorPage />} />
            <Route path="automate/products/:id" element={<KeyedByParams><ProductEditorPage /></KeyedByParams>} />
            <Route path="automate/workflows" element={<Navigate to="/admin/requests?tab=workflows" replace />} />
            <Route path="automate/requests" element={<Navigate to="/admin/requests?tab=queue" replace />} />
            <Route path="automate/requests/:id" element={<KeyedByParams><RequestDetailAdminPage /></KeyedByParams>} />
            <Route path="automate/sweeps" element={<Navigate to="/admin/requests?tab=sweeps" replace />} />
            <Route path="automate/tasks" element={<Navigate to="/admin/requests?tab=tasks" replace />} />
            <Route path="automate/sweeps/:id" element={<KeyedByParams><SweepDetailPage /></KeyedByParams>} />
            {/* Relative paths, and the literal segment before the parametric one. */}
            {/* One governance destination. The seven old paths redirect —
                they appear in exported reports and in audit tickets. */}
            <Route path="govern" element={<GovernPage />} />
            <Route path="govern/findings" element={<Navigate to="/admin/govern?tab=findings" replace />} />
            <Route path="govern/snapshots" element={<Navigate to="/admin/govern?tab=snapshots" replace />} />
            <Route path="govern/snapshots/:id" element={<KeyedByParams><GovernSnapshotDetailPage /></KeyedByParams>} />
            <Route path="govern/reports" element={<Navigate to="/admin/govern?tab=reports" replace />} />
            <Route path="govern/campaigns" element={<Navigate to="/admin/govern?tab=reviews" replace />} />
            {/* Before the parametric route, so "new" is a page rather than an
                id that will 404 on its way to the detail screen. */}
            <Route path="govern/campaigns/new" element={<GovernCampaignNewPage />} />
            <Route path="govern/campaigns/:id" element={<KeyedByParams><GovernCampaignDetailPage /></KeyedByParams>} />
            <Route path="govern/batches/:id" element={<KeyedByParams><GovernBatchPage /></KeyedByParams>} />
            <Route path="reports" element={<ReportsPage />} />
            <Route path="reports/results/:id" element={<KeyedByParams><ReportResultPage /></KeyedByParams>} />
            <Route path="govern/sod" element={<Navigate to="/admin/govern?tab=sod" replace />} />
            <Route path="govern/orphans" element={<Navigate to="/admin/govern?tab=orphans" replace />} />
            <Route path="govern/integrity" element={<Navigate to="/admin/govern?tab=integrity" replace />} />
            <Route path="applications" element={<ApplicationsPage />} />
            <Route path="applications/ssh-ca" element={<SshCaPage />} />
            <Route path="applications/:id" element={<KeyedByParams><ApplicationDetailPage /></KeyedByParams>} />
            <Route path="policy" element={<PoliciesPage />} />
            <Route path="identity-providers" element={<UpstreamsPage />} />
            <Route path="identity-providers/new" element={<UpstreamDetailPage />} />
            <Route path="identity-providers/:id" element={<KeyedByParams><UpstreamDetailPage /></KeyedByParams>} />
            <Route path="windows-sign-in" element={<WindowsSignInPage />} />
            {/* Attention is the audit log filtered, not a second place. */}
            <Route path="activity" element={<ActivityPage />} />
            <Route path="operations" element={<OperationsPage />} />
            <Route path="privacy" element={<PrivacyPage />} />
            <Route path="privacy/:id" element={<KeyedByParams><PrivacyCasePage /></KeyedByParams>} />
            <Route path="audit" element={<Navigate to="/admin/activity?tab=all" replace />} />
            <Route path="exports" element={<Navigate to="/admin/activity?tab=exports" replace />} />
            <Route path="roles" element={<RolesPage />} />
            <Route path="settings" element={<TenantSettingsPage />} />
            {/* Branding and webhooks are tabs of Settings. Redirected, not
                dropped: both paths are linked from the tenant docs. */}
            <Route path="branding" element={<Navigate to="/admin/settings?tab=branding" replace />} />
            <Route path="webhooks" element={<Navigate to="/admin/settings?tab=webhooks" replace />} />
            <Route path="incidents" element={<Navigate to="/admin/activity?tab=attention" replace />} />
            {/* Updates and backups are tabs of Maintenance. Redirected, not
                dropped: incidents and the operating guide link both paths. */}
            <Route path="maintenance" element={<MaintenancePage />} />
            <Route path="updates" element={<Navigate to="/admin/maintenance?tab=updates" replace />} />
            <Route path="backups" element={<Navigate to="/admin/maintenance?tab=backups" replace />} />
            <Route path="*" element={<Navigate to="/admin" replace />} />
          </Routes>
          </Suspense>
          </RouteBoundary>
      </div>
    </AppShell>
  );
}
