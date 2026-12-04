/**
 * The administrative console's strings, in English: the source, and the type.
 *
 * Imported only by console code, so it lands in the console chunk and never
 * in the sign-in page's. Translations are `./<locale>.ts`, each loaded on its
 * own when a console route first renders in that language.
 *
 * Keys are `<area>.<name>`: `console.*` for the chrome every page shares (the
 * rail, breadcrumbs, banners, shared controls), and the page's own area for
 * everything else (`targets.*`, `runs.*`). A page's keys are its own even when
 * the English happens to match another page's: "Status" as a column and
 * "Status" as a filter can need different words, and a sentence fragment
 * shared across two sentences pins one grammatical case on both.
 */
export const consoleEn = {
  // The rail.
  'console.nav.overview': 'Overview',
  'console.nav.directory': 'Directory',
  'console.nav.access': 'Access',
  'console.nav.connected': 'Connected systems',
  'console.nav.system': 'System',
  'console.nav.users': 'Users',
  'console.nav.groups': 'Groups',
  'console.nav.org_units': 'Org units',
  'console.nav.privacy': 'Privacy requests',
  'console.nav.applications': 'Applications',
  'console.nav.policy': 'Authentication policy',
  'console.nav.requests': 'Requests',
  'console.nav.governance': 'Governance',
  'console.nav.sources': 'Sources',
  'console.nav.targets': 'Target systems',
  'console.nav.provisioning_setup': 'Provisioning setup',
  'console.nav.employee_work': 'Employee work',
  'console.nav.lifecycle_policy': 'Lifecycle policy',
  'console.nav.roles': 'Roles',
  'console.nav.activity': 'Activity',
  'console.nav.operations': 'Operations',
  'console.nav.settings': 'Settings',
  'console.nav.updates': 'Updates',
  'console.nav.backups': 'Backups',
  'console.nav.menu': 'Menu',
  'console.nav.close': 'Close',
  'console.nav.need_action_one': '{count} needs action',
  'console.nav.need_action_other': '{count} need action',

  'console.loading_page': 'Loading page',

  // Breadcrumbs: the noun for a record whose name is not known yet, and the
  // named sub-pages of a record.
  'console.breadcrumb': 'Breadcrumb',
  'console.noun.account': 'Account',
  'console.noun.person': 'Person',
  'console.noun.group': 'Group',
  'console.noun.org_unit': 'Org unit',
  'console.noun.application': 'Application',
  'console.noun.source': 'Source',
  'console.noun.hr_source': 'HR source',
  'console.noun.import_run': 'Import run',
  'console.noun.sync_run': 'Sync run',
  'console.noun.target': 'Target',
  'console.noun.run': 'Run',
  'console.noun.operation': 'Operation',
  'console.noun.request': 'Request',
  'console.noun.product': 'Product',
  'console.noun.sweep': 'Sweep',
  'console.noun.snapshot': 'Snapshot',
  'console.noun.review': 'Review',
  'console.noun.batch': 'Batch',
  'console.sub.access': 'Access',
  'console.sub.profile': 'Account profile',
  'console.sub.rules': 'Business rules',
  'console.sub.runs': 'Runs',
  'console.sub.new': 'New',
  'console.sub.manual': 'Manual',
  'console.sub.unlinked': 'Unlinked accounts',

  // DeleteButton. `{label}` is the kind of record ("target") and `{name}` the
  // word the reader types to confirm.
  'console.delete.open': 'Delete',
  'console.delete.title': 'Delete {label} {name}?',
  'console.delete.type_to_confirm': 'Type {name} to confirm',
  'console.delete.confirm': 'Delete {label}',
  'console.delete.failed': '{name} was not deleted.',

  // The banners above every page.
  'console.restore.title': 'Background work paused after restore',
  'console.restore.from': 'Restored from {backup}.',
  'console.restore.from_taken': 'Restored from {backup}, taken {taken}.',
  'console.restore.waiting': 'Scheduled runs, queued jobs and writes to target systems wait until resumed.',
  'console.restore.resume': 'Resume',
  'console.restore.confirm_title': 'Resume background work?',
  'console.restore.confirm_body':
    'Scheduled runs and queued jobs start, and target systems accept writes again, in every tenant.',
  'console.restore.failed': 'Resume failed.',
  'console.breakglass.active': 'Emergency access active: {name} until {until}',
  'console.breakglass.requested': 'Emergency access requested: {name}, starts {starts}',
  'console.breakglass.account': 'emergency account',
  'console.breakglass.you': 'You are signed in with this access.',
  'console.breakglass.reason': 'Reason: {reason}',
  'console.breakglass.review': 'Review',
  'console.breakglass.reviews_due_one': '{count} emergency access review due',
  'console.breakglass.reviews_due_other': '{count} emergency access reviews due',
  'console.breakglass.complete_review': 'Complete review',
  'console.held.reason': 'Reason for the approver',
  'console.held.too_short': 'At least {count} characters',
  'console.held.send': 'Send for approval',

  // Asked when a link would leave an editor with unsaved changes.
  'console.unsaved.title': 'Leave without saving?',
  'console.unsaved.body': 'Changes on this page are not saved.',
  'console.unsaved.stay': 'Keep editing',
  'console.unsaved.leave': 'Discard changes',

  // The external-write stop, on the target list and on each target.
  'writeStop.tenant_title': 'Tenant-wide external writes',
  'writeStop.tenant_stopped': 'Provisioning writes stopped for every target',
  'writeStop.tenant_unreadable': 'The tenant-wide external-write stop could not be read: {error}',
  'writeStop.target_title': 'External writes',
  'writeStop.target_stopped': 'Provisioning writes are stopped',
  'writeStop.failed': 'External writes could not be stopped or resumed.',
  'writeStop.paused': 'Paused',
  'writeStop.allowed': 'Allowed',
  'writeStop.default_reason': 'Emergency stop',
  'writeStop.summary_expires': '{reason} · paused {paused} · expires {expires}',
  'writeStop.summary_no_expiry': '{reason} · paused {paused} · no automatic expiry',
  'writeStop.resume_reason': 'Reason for resuming',
  'writeStop.request_resume': 'Request reviewed resume',
  'writeStop.needs_other_admin': 'Needs another administrator',
  'writeStop.stop': 'Stop writes',
  'writeStop.stop_group': 'Stop external writes',
  'writeStop.stop_reason': 'Reason for stopping writes',
  'writeStop.expiry': 'Automatic expiry (optional, maximum 30 days)',
  'writeStop.stop_confirm': 'Stop external writes',

  // Run and action states, shared by every list of runs.
  'runState.queued': 'Queued',
  'runState.running': 'Running',
  'runState.applying': 'Applying',
  'runState.building': 'Building',
  'runState.computing': 'Computing',
  'runState.previewed': 'Previewed',
  'runState.awaiting_approval': 'Awaiting approval',
  'runState.blocked': 'Blocked',
  'runState.failed': 'Failed',
  'runState.partially_applied': 'Partially applied',
  'runState.applied': 'Applied',
  'runState.complete': 'Complete',
  'runState.completed': 'Completed',
  'runState.succeeded': 'Succeeded',
  'runState.cancelled': 'Cancelled',
  'runState.superseded': 'Superseded',
  'actionState.proposed': 'Proposed',
  'actionState.dispatched': 'Dispatched',
  'actionState.confirmed': 'Confirmed',
  'actionState.in_flight': 'In flight',
  'actionState.pending_retry': 'Awaiting retry',
  'actionState.applied': 'Applied',
  'actionState.conflict': 'Conflict',
  'actionState.failed': 'Failed',
  'actionState.refused': 'Refused',
  'actionState.skipped': 'Skipped',
  'actionState.superseded': 'Superseded',

  // Target systems list.
  'targets.title': 'Target systems',
  'targets.type_remote': 'Connector service',
  'targets.new': 'New target',
  'targets.stat_targets': 'Targets',
  'targets.stat_enabled': 'Enabled',
  'targets.stat_skipping': 'Skipping runs',
  'targets.empty': 'No targets yet',
  'targets.connect': 'Connect a target',
  'targets.col_name': 'Name',
  'targets.col_enforcement': 'Enforcement',
  'targets.col_schedule': 'Schedule',
  'targets.col_last_run': 'Last run',
  'targets.col_status': 'Status',
  'targets.mode_additive': 'additive',
  'targets.mode_authoritative': 'authoritative',
  'targets.by_hand': 'By hand only',
  'targets.never_run': 'Never run',
  'targets.disabled': 'Disabled',
  'targets.skipped_one': '{count} scheduled run skipped',
  'targets.skipped_other': '{count} scheduled runs skipped',
  'targets.no_completed_run': 'No completed run yet',
  // `{duration}` is one of `targets.minutes`/`hours`/`days`, written in the
  // form these two sentences need.
  'targets.no_completed_run_for': 'No completed run for {duration}',
  'targets.ran_ago': 'Ran {duration} ago',
  'targets.ran_last_hour': 'Ran in the last hour',
  'targets.minutes_one': '{count} minute',
  'targets.minutes_other': '{count} minutes',
  'targets.hours_one': '{count} hour',
  'targets.hours_other': '{count} hours',
  'targets.days_one': '{count} day',
  'targets.days_other': '{count} days',

  // Sources, and its Runs tab.
  'sources.title': 'Sources',
  'sources.stat_sources': 'Sources',
  'sources.stat_duplicates': 'Duplicate reviews',
  'sources.stat_runs': 'Runs',
  'sources.stat_failed': 'Failed runs',
  'sources.stat_blocked': 'Blocked runs',
  'sources.tab_directory': 'Directory',
  'sources.tab_hr': 'HR feeds',
  'sources.tab_reference': 'Reference data',
  'sources.tab_runs': 'Runs',
  'sources.tab_duplicates': 'Duplicate reviews',
  'runs.empty': 'No runs yet',
  'runs.go_to_sources': 'Go to sources',
  'runs.table': 'Runs',
  'runs.col_started': 'Started',
  'runs.col_source': 'Source',
  'runs.col_reads': 'Reads',
  'runs.col_records': 'Records read',
  'runs.col_status': 'Status',
  'runs.family_directory': 'Directory',
  'runs.family_people': 'People',

  // Settings, Webhooks.
  'webhooks.group_lifecycle_alerts': 'Lifecycle alerts',
  'webhooks.group_lifecycle_steps': 'Lifecycle steps for a person',
} as const;

export type ConsoleKey = keyof typeof consoleEn;

/** A console translation: partial, falling back to English key by key. */
export type ConsoleCatalog = Partial<Record<ConsoleKey, string>>;
