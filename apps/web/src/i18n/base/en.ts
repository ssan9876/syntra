import { uiMessages } from '@syntra/ui';

/**
 * The BASE catalog: sign in, forgotten password, second factor, enrolment,
 * password renewal, the portal, the header shared with the console, and the
 * strings of the `@syntra/ui` components.
 *
 * Everything here ships in the entry chunk, because the sign-in page must
 * render in the reader's language on its first paint and must load on a bad
 * connection. Keep it to what those screens use. Strings used only by the
 * administrative console belong in `../console/`, which is loaded by console
 * routes alone, one language at a time.
 *
 * English is the SOURCE, and its keys are the type. A locale missing a key
 * falls back to English rather than rendering the key: a screen reading
 * `login.submit` is a screen nobody can use, and a missing translation is a
 * gap in a catalogue, not a reason to break a sign-in.
 */
export const en = {
  ...uiMessages,

  'common.back_to_sign_in': 'Back to sign in',
  'common.cancel': 'Cancel',
  'common.continue': 'Continue',
  'common.changes_saved': 'Changes saved',
  'common.created': 'Created',
  'common.not_saved': 'Not saved',
  'common.not_saved_retry': 'Not saved. Try again.',
  'common.check_first': 'Check this first',
  'common.unsaved_changes': 'Unsaved changes',
  'common.language': 'Language',
  'common.loading': 'Loading',
  'common.rate_limited': 'Too many attempts. Wait a minute and try again.',
  'common.load_failed': 'This page did not load. Try again.',
  'common.session_ended': 'Your session has ended. Sign in again to continue.',
  'common.forbidden': 'You do not have permission to view this.',
  'common.not_found': 'That record no longer exists.',

  'api.request_failed': 'Request failed (HTTP {status})',
  'api.change_held_title': 'Sent for approval',
  'api.change_held': 'Waiting for a second administrator: {summary}. Approve it under Settings → Change control.',
  'api.demo_title': 'Turned off in this demo',
  'api.demo_break_glass': 'Break-glass is turned off in this demo.',
  'api.demo_update': 'Updates are turned off in this demo.',
  'api.demo_backup': 'Backups and restores are turned off in this demo.',
  'api.demo_credential': 'Credential changes are turned off in this demo.',
  'api.demo_api_token': 'New API tokens are turned off in this demo.',

  'login.title': 'Sign in',
  'login.login': 'Login',
  'login.password': 'Password',
  'login.submit': 'Sign in',
  'login.forgot': 'Forgotten your password?',
  'login.help': 'Trouble signing in? Contact your IT administrator.',
  'login.trouble': 'Trouble signing in?',
  'common.get_help': 'Get help',
  'login.failed': 'Wrong login or password.',

  'forgot.title': 'Reset your password',
  'forgot.field': 'Login or email',
  'forgot.submit': 'Send the link',
  'forgot.sent_title': 'Check your inbox',
  // Says "if", and means it. The server answers identically whether or not the
  // account exists, and a translation that promised delivery would give away
  // what the endpoint carefully does not.
  'forgot.sent':
    'If that account exists, a link is on its way. It works once and expires in 30 minutes.',

  'reset.title': 'Choose a new password',
  'reset.password': 'New password',
  'reset.confirm': 'New password again',
  'reset.submit': 'Save the new password',
  'reset.mismatch': 'Those two passwords are not the same.',

  'renew.title': 'Your password has expired',
  'renew.lead': 'Choose a new one to carry on.',
  'reset.too_short': 'At least 12 characters.',
  'reset.factor_totp': 'Code from your app',
  'reset.factor_hint': 'Your account has a second factor. Enter its code too.',
  'renew.too_short': 'At least 12 characters, and not one you have used before.',
  'renew.submit': 'Save and sign in',

  'mfa.title': 'One more step',
  'mfa.code': 'Code',
  'mfa.verify': 'Verify',
  'mfa.wrong_code': 'Wrong code. Try the next one your app shows.',
  'mfa.use_recovery': 'Use a recovery code instead',
  'mfa.recovery_code': 'Recovery code',
  'mfa.use_key': 'Use your security key',
  'mfa.email_send': 'Send me a code',
  // "If", for the same reason as `forgot.sent`.
  'mfa.email_sent': 'If a code can be sent to your address, it is on its way.',
  'mfa.expired': 'That step expired. Sign in again.',
  'mfa.totp_code': 'Six-digit code',
  'mfa.email_code': 'Code from your email',
  'mfa.email_resend': 'Send it again',
  'mfa.recovery_hint': 'One of the recovery codes you saved at setup.',
  'mfa.webauthn_lead': 'Use your security key or passkey when the browser asks.',
  'mfa.use_totp': 'Use a code from your app',
  'mfa.use_email': 'Email me a code',

  'enrol.title': 'Set up a second factor',
  'enrol.totp': 'Authenticator app',
  'enrol.webauthn': 'Security key or passkey',
  'enrol.email_otp': 'Emailed code',
  'enrol.start': 'Start',
  'enrol.scan': 'Scan this with your app, then type the code it shows.',
  'enrol.qr_alt': 'QR code for your authenticator app',
  'enrol.cannot_scan': 'Cannot scan? Enter this key instead:',
  'enrol.confirm': 'Confirm',
  'enrol.name_key': 'Name this key',
  'enrol.switch_to_key': 'Use a security key instead',
  'enrol.switch_to_app': 'Use an app instead',

  'portal.title': 'Your applications',
  'portal.empty': 'No applications yet.',
  'portal.search': 'Search',
  'portal.sign_out': 'Sign out',
  'portal.greeting': 'Good day, {name}',
  'portal.empty_title': 'No applications assigned yet',
  'portal.other_group': 'Everything else',
  'portal.pinned': 'Pinned',
  'portal.recent': 'Recently used',
  'portal.all_group': 'All applications',
  'portal.pin': 'Pin',
  'portal.unpin': 'Unpin',
  'portal.pin_label': 'Pin {name}',
  'portal.unpin_label': 'Unpin {name}',
  'portal.filter': 'Filter applications',
  'portal.no_match': 'No applications match “{query}”',
  'portal.clear_filter': 'Clear filter',
  'portal.ready': '{name} is ready to open.',
  'portal.open_app': 'Open {name}',
  'shell.administration': 'Administration',
  'shell.security': 'Security',
  'shell.portal_nav': 'Portal',
  'shell.skip_to_content': 'Skip to main content',

  'security.key_removed_codes_one': 'Key removed. {count} unused recovery code stopped working.',
  'security.key_removed_codes_other': 'Key removed. {count} unused recovery codes stopped working.',
  'security.totp_removed_codes_one': 'Authenticator app removed. {count} unused recovery code stopped working.',
  'security.totp_removed_codes_other': 'Authenticator app removed. {count} unused recovery codes stopped working.',
  'security.codes_remaining_one': '{count} unused code remaining.',
  'security.codes_remaining_other': '{count} unused codes remaining.',

  'nav.applications': 'Applications',
  'nav.catalog': 'Request access',
  'nav.requests': 'My requests',
  'nav.access': 'My access',
  'nav.approvals': 'Approvals',
  'nav.managed': 'Managed by me',
  'nav.tasks': 'Tasks',
  'nav.reviews': 'Reviews',
  // Access durations: the request form, the catalog, approvals, My access,
  // and the product editor in the console.
  'duration.unit': 'Unit',
  'duration.unit_hours': 'Hours',
  'duration.unit_days': 'Days',
  'duration.minutes_one': '{count} minute',
  'duration.minutes_other': '{count} minutes',
  'duration.hours_one': '{count} hour',
  'duration.hours_other': '{count} hours',
  'duration.days_one': '{count} day',
  'duration.days_other': '{count} days',
  'duration.left_minutes_one': '{count} minute left',
  'duration.left_minutes_other': '{count} minutes left',
  'duration.left_hours_one': '{count} hour left',
  'duration.left_hours_other': '{count} hours left',
  'duration.left_days_one': '{count} day left',
  'duration.left_days_other': '{count} days left',
  'duration.ending': 'Ending now',
  'request.duration': 'For how long?',
  'request.duration_up_to': 'Up to {duration}',
  'approvals.shorten_to': 'Shorten to (asked for {duration})',
  'app_passwords.title': 'App passwords',
  'app_passwords.empty': 'No app passwords yet',
  'app_passwords.no_apps': 'No LDAP applications assigned to you',
  'app_passwords.application': 'Application',
  'app_passwords.name': 'Name',
  'app_passwords.expires': 'Expires',
  'app_passwords.expires_never': 'Never',
  'app_passwords.expires_days': 'In {count} days',
  'app_passwords.create': 'Create app password',
  'app_passwords.created_title': 'App password for {app}',
  'app_passwords.shown_once': 'Shown once. Copy it now.',
  'app_passwords.bind_dn': 'Bind DN',
  'app_passwords.password': 'Password',
  'app_passwords.done': 'Done',
  'app_passwords.revoke': 'Revoke',
  'app_passwords.revoked': 'Revoked',
  'app_passwords.expired': 'Expired',
  'app_passwords.revoked_toast': 'App password "{name}" revoked',
  'app_passwords.last_used': 'Last used {date}',
  'app_passwords.never_used': 'Never used',
  'app_passwords.expires_on': 'Expires {date}',
  'app_passwords.expires_year': 'In 1 year',
  'app_passwords.expired_on': 'Expired {date}',
  'app_passwords.no_expiry': 'No expiry',
  'app_passwords.load_failed': 'App passwords did not load. Try again.',
  'app_passwords.not_created': 'App password not created. Try again.',
  'app_passwords.not_revoked': 'App password "{name}" not revoked. Try again.',
  'login.step_up': 'Sign in with your second factor to continue.',
  'app_passwords.step_up': 'Sign in again with a second factor to create an app password.',
  'app_passwords.sign_in_again': 'Sign in again',
  'app_passwords.created_on': 'Created {date}',
  // SSH certificates.
  'ssh_portal.title': 'SSH certificates',
  'ssh_portal.no_apps': 'No SSH applications assigned to you',
  'ssh_portal.application': 'Servers',
  'ssh_portal.public_key': 'Public key',
  'ssh_portal.public_key_help': 'The contents of your .pub file, for example ~/.ssh/id_ed25519.pub. Never the private key.',
  'ssh_portal.get': 'Get certificate',
  'ssh_portal.max': 'Valid for up to {hours} hours. Logins: {principals}.',
  'ssh_portal.issued_title': 'Certificate for {app}',
  'ssh_portal.save_as': 'Save it as {file}, beside your key. Then connect as usual:',
  'ssh_portal.valid_until': 'Valid until {date}',
  'ssh_portal.limited': 'Valid until {date}, when your access ends',
  'ssh_portal.done': 'Done',
  'ssh_portal.not_issued': 'Certificate not issued. Try again.',
  'ssh_portal.step_up': 'Sign in again with a second factor to get a certificate for {app}.',
  'ssh_portal.sign_in_again': 'Sign in again',
  'ssh_portal.yours': 'Your certificates',
  'ssh_portal.empty': 'No certificates yet',
  'ssh_portal.detail': '{app} · serial {serial} · until {date}',
  'ssh_portal.revoke': 'Revoke',
  'ssh_portal.revoked': 'Revoked',
  'ssh_portal.revoked_toast': 'Certificate {serial} revoked',
  'ssh_portal.not_revoked': 'Certificate {serial} not revoked. Try again.',
  'ssh_portal.load_failed': 'SSH certificates did not load. Try again.',
} as const;

/** Every base key the application may ask for. English is the source of truth. */
export type MessageKey = keyof typeof en;

/**
 * A translation. Partial on purpose.
 *
 * `Partial` rather than a full `Record`, so adding an English string does not
 * break the build for every locale at once — which in practice means either
 * the string does not get added or the locales get filled with English text
 * pretending to be translated. A missing key falls back, visibly and safely.
 */
export type Catalog = Partial<Record<MessageKey, string>>;
