import { useEffect, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useCan } from '../../session/SessionProvider.js';
import { api } from '../../session/api.js';
import { usePoll } from '../../session/use-poll.js';
import { Icon, type IconName } from '../../components/icons.js';
import { useConsoleT, type ConsoleKey } from '../../i18n/console/index.js';
import { LanguagePicker, useLocale } from '../../i18n/LocaleProvider.js';

export interface NavItem {
  to: string;
  /** A catalog key; the rail renders it in the reader's language. */
  label: ConsoleKey;
  permission: string;
  icon: IconName;
  /**
   * A live count worth seeing from anywhere in the console. Only for a
   * destination whose whole job is a queue of things somebody has to act on:
   * a count beside "Groups" would be a figure, not a signal, and a rail of
   * figures is a rail nobody reads.
   */
  signal?: 'employeeWork';
}

export interface NavGroup {
  /** Shown above the group, as a catalog key. Also what a folded group is remembered by. */
  label: ConsoleKey;
  items: NavItem[];
}

/**
 * The console's navigation: two links above four groups, eighteen in all.
 *
 * Overview and Employee work sit above the groups: the front page, and the
 * queue an administrator works every morning. The queue was the fourth link
 * of the third group, below two setup pages opened once a quarter.
 *
 * Updates and Backups are tabs of Maintenance, and Provisioning setup and
 * Lifecycle policy are tabs of Lifecycle, under the rule below.
 *
 * It was twenty-nine links in six groups, and before that twenty-three in one
 * flat list. Grouping them fixed the flatness but not the length: an
 * administrator still met a wall of labels and had to read most of it to find
 * the one destination they wanted, and several of those labels existed only to
 * distinguish themselves from a neighbour — "Users" against "People", "Sync
 * runs" against "Directory sources", "What needs attention" against "Audit
 * log".
 *
 * Sixteen of them are gone, into tabs. The rule applied was that two links
 * belong together when they are two VIEWS of one subject rather than two
 * subjects: a run is a source's history, attention is the audit log filtered,
 * branding is part of configuring a tenant. Where they are genuinely different
 * subjects they stayed apart — Groups is not a view of Users, and Targets is
 * not a view of Sources.
 *
 * Nothing here is a group of one. "Requests" inside a group labelled
 * "Requests" is a heading that repeats its only child, which is the same
 * failure as a paragraph explaining a control: structure spent saying nothing.
 * The four groups that remain each hold real siblings.
 */
export const GROUPS: NavGroup[] = [
  {
    label: 'console.nav.directory',
    items: [
      // People, accounts and import are one destination. They were three
      // links in this group, and every one of them carried a paragraph
      // pointing at the other two.
      { to: '/admin/users', label: 'console.nav.users', permission: 'directory.read', icon: 'users' },
      { to: '/admin/groups', label: 'console.nav.groups', permission: 'directory.read', icon: 'groups' },
      { to: '/admin/org-units', label: 'console.nav.org_units', permission: 'directory.read', icon: 'orgUnits' },
      // Data-subject requests: about people, so beside them. Its own
      // permission, because a privacy officer is routinely not a directory
      // administrator.
      { to: '/admin/privacy', label: 'console.nav.privacy', permission: 'privacy.manage', icon: 'privacy' },
    ],
  },
  {
    label: 'console.nav.access',
    items: [
      { to: '/admin/applications', label: 'console.nav.applications', permission: 'access.read', icon: 'applications' },
      { to: '/admin/policy', label: 'console.nav.policy', permission: 'policy.read', icon: 'policy' },
      // Where people sign in from outside: upstream SAML and OIDC providers.
      { to: '/admin/identity-providers', label: 'console.nav.identity_providers', permission: 'access.read', icon: 'signIn' },
      { to: '/admin/windows-sign-in', label: 'console.nav.windows_sign_in', permission: 'access.read', icon: 'roles' },
      // The five stages of one request pipeline, and the seven objects of one
      // governance module. Both sit under Access because that is what they are
      // about: asking for it, and checking who has it.
      { to: '/admin/requests', label: 'console.nav.requests', permission: 'automate.read', icon: 'requests' },
      { to: '/admin/govern', label: 'console.nav.governance', permission: 'govern.read', icon: 'governance' },
      // Most reports are Governance's; the sign-in report is the audit log's,
      // and the page itself offers each reader only what they may run.
      { to: '/admin/reports', label: 'console.nav.reports', permission: 'govern.read', icon: 'reports' },
    ],
  },
  {
    label: 'console.nav.connected',
    items: [
      // Runs are a tab of Sources: a run is a source's history, not its peer.
      //
      // "Sources", not "Directory sources", because there are two families
      // behind it now -- directories and HR exports. "Directory sources"
      // beside "People sources" would be two labels existing only to
      // distinguish themselves from each other, which is the failure this
      // file's header records sixteen links being removed for.
      { to: '/admin/sources', label: 'console.nav.sources', permission: 'sync.read', icon: 'sources' },
      { to: '/admin/targets', label: 'console.nav.targets', permission: 'provision.read', icon: 'targets' },
      // The setup checklist and the lifecycle policy: both set how joiners,
      // movers and leavers are provisioned, and both are opened rarely.
      { to: '/admin/lifecycle', label: 'console.nav.lifecycle', permission: 'provision.read', icon: 'lifecycle' },
    ],
  },
  {
    label: 'console.nav.system',
    items: [
      // `rbac.manage`, which until the role API existed gated nothing at all.
      { to: '/admin/roles', label: 'console.nav.roles', permission: 'rbac.manage', icon: 'roles' },
      // Its label used to be a sentence — "What needs attention" — because
      // "Incidents" would not have explained itself. As a pair of tabs,
      // Attention beside All events, the filter shows what it is.
      { to: '/admin/activity', label: 'console.nav.activity', permission: 'audit.read', icon: 'activity' },
      // Service status, stuck background work and the support bundle. The
      // same permission as Activity: it gathers what is visible elsewhere.
      { to: '/admin/operations', label: 'console.nav.operations', permission: 'audit.read', icon: 'operations' },
      // Sign-in, branding and webhooks: three links all gated on
      // `tenant.manage`, all configuring the same tenant.
      { to: '/admin/settings', label: 'console.nav.settings', permission: 'tenant.manage', icon: 'settings' },
      // `deployment.manage`, not `tenant.manage`: this updates the
      // installation every tenant shares, not one tenant's configuration.
      // Updates and backups are one subject, keeping the installation
      // running, and an update starts from a backup.
      { to: '/admin/maintenance', label: 'console.nav.maintenance', permission: 'deployment.manage', icon: 'updates' },
    ],
  },
];

/**
 * The console's front page, above the groups rather than in one: it belongs
 * to none of them, and a group called "Home" holding one link is the group of
 * one this file forbids.
 */
export const OVERVIEW: NavItem = {
  to: '/admin',
  label: 'console.nav.overview',
  permission: '',
  icon: 'overview',
};

/**
 * The work queue, above the groups beside Overview. It is where a morning
 * starts, and it carries the rail's only count.
 */
export const EMPLOYEE_WORK: NavItem = {
  to: '/admin/employee-work',
  label: 'console.nav.employee_work',
  permission: 'provision.read',
  icon: 'work',
  signal: 'employeeWork',
};

const COLLAPSED_KEY = 'syntra.nav.collapsed';

/**
 * Which groups the reader folded away, remembered in their browser.
 *
 * A convenience, so storage failing -- a private window, blocked site data --
 * just means every group starts open. It is never allowed to throw.
 */
function useCollapsedGroups() {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem(COLLAPSED_KEY);
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set();
    }
  });
  const toggle = (label: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      try {
        window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // Remembering is optional; folding still works for this visit.
      }
      return next;
    });
  return { collapsed, toggle };
}

interface WorkLanes {
  action: number;
  waiting: number;
  blocked: number;
  overdue: number;
}

/**
 * The employee-work lanes, for the badge on the rail.
 *
 * Polled once a minute and again on each navigation, so the count a reader
 * sees after clearing a lane is the new one. Silent on failure: a badge that
 * cannot load is a badge that is absent, never an error on every page of the
 * console.
 */
function useWorkSignal(enabled: boolean): WorkLanes | null {
  const [lanes, setLanes] = useState<WorkLanes | null>(null);
  const { pathname } = useLocation();
  usePoll(
    (init) =>
      api<{ lanes?: WorkLanes }>('/api/admin/employee-work?pageSize=1', init).then((body) => {
        if (body.lanes) setLanes(body.lanes);
      }),
    60_000,
    [pathname],
    enabled,
  );
  return enabled ? lanes : null;
}

/**
 * The rail.
 *
 * `--surface-2` is what DESIGN.md assigns to "Sidebar, toolbars, table head",
 * and the tables have always used it. The sidebar did not, so it sat on the
 * page background with nothing separating it from the content — the tokens
 * were right and the markup had drifted from them.
 *
 * Sticky under the header rather than scrolling with the page. Seventeen links
 * now fit a laptop screen where twenty-nine did not, but an administrator two
 * thirds of the way down a table of people should still not have to scroll
 * back up to move between sections.
 *
 * Each link carries an icon BESIDE its label. The icon is for the reader who
 * already knows the rail and is scanning for a shape; the label stays for
 * everybody else, and an icon-only rail would ask a nurse-turned-HR-admin to
 * learn sixteen pictures.
 */
export function AdminNav() {
  // `useCan`, not `useSession`. This component only decides whether to OFFER
  // a link, which is the case `useCan` documents itself for: it answers false
  // where there is no provider instead of throwing, so a rail rendered out of
  // context hides links rather than taking the page down with it.
  const can = useCan();
  const t = useConsoleT();

  // Hiding a link the caller cannot use is courtesy, not enforcement: the
  // server refuses the request either way. A group whose every item is hidden
  // takes its heading with it — a lone "Governance" label above nothing reads
  // as a broken page rather than as a permission boundary.
  const groups = GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => can(item.permission)),
  })).filter((group) => group.items.length > 0);

  // The queue endpoint asks for all three; offering a badge the server will
  // refuse would be a request per minute that can only fail.
  const lanes = useWorkSignal(can('provision.read') && can('directory.read') && can('identity.read'));

  /**
   * Below the `lg` breakpoint the rail is a menu, closed by default.
   *
   * It stacks above the content there, and seventeen links in four groups is a
   * whole phone screen: every console page opened with a scroll past the
   * navigation before its title. Closed, it is one row that names where you
   * are; it closes again on every navigation so the page you chose is what
   * you see. At `lg` and up it is the rail, always open.
   */
  const { pathname } = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [pathname]);
  // Overview shows whenever anything else does; it asks for no permission.
  const top = [...(groups.length > 0 ? [OVERVIEW] : []), ...(can(EMPLOYEE_WORK.permission) ? [EMPLOYEE_WORK] : [])];
  const current =
    pathname === OVERVIEW.to || pathname === `${OVERVIEW.to}/`
      ? OVERVIEW
      : [...top.filter((item) => item !== OVERVIEW), ...groups.flatMap((group) => group.items)].find((item) =>
          pathname.startsWith(item.to),
        );
  const { collapsed, toggle } = useCollapsedGroups();

  return (
    <nav
      aria-label={t('shell.administration')}
      className="shrink-0 border-border-subtle bg-surface-2 lg:sticky lg:top-14 lg:h-[calc(100dvh-3.5rem)] lg:w-60 lg:overflow-y-auto lg:border-r max-lg:border-b"
    >
      <button
        type="button"
        aria-expanded={menuOpen}
        aria-controls="admin-nav-groups"
        onClick={() => setMenuOpen((open) => !open)}
        className="flex w-full items-center gap-2.5 px-6 py-3 text-sm font-semibold text-ink max-sm:px-4 lg:hidden"
      >
        {current ? <Icon name={current.icon} className="size-4 text-primary" /> : null}
        <span className="flex-1 text-left">{current ? t(current.label) : t('console.nav.menu')}</span>
        {lanes && !menuOpen && <WorkBadge lanes={lanes} />}
        <span className="text-muted">{menuOpen ? t('console.nav.close') : t('console.nav.menu')}</span>
        <svg viewBox="0 0 12 12" className={`size-3 text-muted transition-transform duration-150 ${menuOpen ? 'rotate-180' : ''}`} aria-hidden="true">
          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      <div
        id="admin-nav-groups"
        className={`px-3 py-5 max-lg:px-6 max-lg:pt-0 max-lg:pb-4 max-sm:px-4 ${menuOpen ? '' : 'max-lg:hidden'}`}
      >
        {top.length > 0 && (
          <ul className="space-y-px">
            {top.map((item) => (
              <li key={item.to}>
                <NavLink to={item.to} end={item === OVERVIEW} className={({ isActive }) => linkClass(isActive)}>
                  {({ isActive }) => (
                    <>
                      <Icon
                        name={item.icon}
                        className={`size-4 ${isActive ? 'text-primary' : 'text-muted group-hover:text-ink'}`}
                      />
                      <span className="min-w-0 flex-1 truncate">{t(item.label)}</span>
                      {item.signal === 'employeeWork' && lanes && <WorkBadge lanes={lanes} />}
                    </>
                  )}
                </NavLink>
              </li>
            ))}
          </ul>
        )}
        {groups.map((group) => {
          // The group holding the current page never folds: a rail that hides
          // where you are has stopped answering the one question it is for.
          const holdsCurrent = group.items.some((item) => item === current);
          const open = holdsCurrent || !collapsed.has(group.label);
          const id = `nav-group-${group.label.replace(/^console\.nav\./, '').replace(/_/g, '-')}`;
          return (
          <div key={group.label} className="mt-5">
            {/* Sentence case, muted, small. A section label is a signpost and
                should not compete with the destinations under it. */}
            <h2>
              <button
                type="button"
                aria-expanded={open}
                aria-controls={id}
                disabled={holdsCurrent}
                onClick={() => toggle(group.label)}
                className="group/heading flex w-full items-center gap-1.5 rounded-control px-3 pb-1.5 pt-1 text-left text-xs font-semibold tracking-wide text-muted transition-colors duration-150 ease-out-quart enabled:hover:text-ink disabled:cursor-default"
              >
                <span className="flex-1">{t(group.label)}</span>
                <svg
                  viewBox="0 0 12 12"
                  className={`size-3 transition-transform duration-150 ease-out-quart ${open ? '' : '-rotate-90'} ${holdsCurrent ? 'opacity-0' : 'opacity-60 group-hover/heading:opacity-100'}`}
                  aria-hidden="true"
                >
                  <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </button>
            </h2>
            <ul id={id} className="space-y-px" hidden={!open}>
              {group.items.map((item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    className={({ isActive }) => linkClass(isActive)}
                  >
                    {({ isActive }) => (
                      <>
                        <Icon
                          name={item.icon}
                          className={`size-4 ${isActive ? 'text-primary' : 'text-muted group-hover:text-ink'}`}
                        />
                        <span className="min-w-0 flex-1 truncate">{t(item.label)}</span>
                      </>
                    )}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
          );
        })}
        {/* The header hides its picker on a phone, where the header row has
            no room; the menu is where a phone reader finds it instead. */}
        <LanguagePicker className="mt-5 flex px-3 sm:hidden" />
      </div>
    </nav>
  );
}

function linkClass(isActive: boolean) {
  return [
    // A finger needs a taller row than a pointer: 44px below `lg`, where the
    // rail is a touch menu.
    'group flex items-center gap-2.5 rounded-control px-3 py-1.5 text-sm max-lg:min-h-11',
    'transition-colors duration-150 ease-out-quart',
    isActive
      ? // The selected item is the only place weight and colour are spent.
        // Everything else stays quiet so that "where am I" is answerable at a
        // glance -- and it gets an edge as well as a tint, because
        // `primary-soft` on `surface-2` is a difference of hue that a
        // washed-out ward monitor flattens.
        'bg-bg font-semibold text-primary shadow-raised ring-1 ring-border-subtle'
      : 'font-medium text-ink/80 hover:bg-bg hover:text-ink',
  ].join(' ');
}

/**
 * How many items somebody must act on: overdue, blocked and needs-action.
 * Waiting work is left out on purpose — it is waiting on a target, and a
 * badge that counts it is a badge that is never zero.
 */
function WorkBadge({ lanes }: { lanes: WorkLanes }) {
  const t = useConsoleT();
  const { format } = useLocale();
  const urgent = lanes.overdue + lanes.blocked;
  const count = urgent + lanes.action;
  if (count === 0) return null;
  return (
    <span
      className={[
        'rounded-full px-1.5 text-xs font-semibold tabular-nums',
        urgent > 0 ? 'bg-danger-soft text-danger' : 'bg-warning-soft text-warning',
      ].join(' ')}
    >
      <span aria-hidden="true">{format.number(count)}</span>
      <span className="sr-only">, {t.plural('console.nav.need_action', count)}</span>
    </span>
  );
}
