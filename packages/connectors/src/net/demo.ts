/**
 * Demo mode's outbound switch (`SYNTRA_DEMO=1`).
 *
 * A public demo hands every visitor an administrator, and an administrator can
 * point a target, a source, a webhook, an audit stream, a back-channel logout
 * URI or a federation metadata URL at any host. In demo mode every one of
 * those connections is refused before a name is resolved, whatever the
 * private-address setting of the deployment or of the record says.
 *
 * Process-wide state rather than an option threaded through every caller:
 * the chokepoints below (`guardedFetch`, `fetchExternalDocument`, the LDAP
 * bind, the SFTP and syslog address checks) are reached from dozens of call
 * sites, and a flag a caller can forget to pass is not a control. It is set
 * once, at startup, from `Config.demo`.
 *
 * The deployment's own SMTP relay (`SMTP_URL`, MailDev in the demo stack) is
 * not routed through here: its address comes from the environment, never
 * from a visitor.
 */
let demo = false;

/** Switches demo mode on or off for this process. Called once at startup; tests reset it. */
export function setOutboundDemoMode(enabled: boolean): void {
  demo = enabled;
}

export function outboundDemoMode(): boolean {
  return demo;
}

export class DemoOutboundRefusedError extends Error {
  readonly code = 'demo_outbound_refused';
  constructor(readonly host: string) {
    super(`Connection to ${host} refused: outbound connections are off in this demo.`);
    this.name = 'DemoOutboundRefusedError';
  }
}

/**
 * Throws `DemoOutboundRefusedError` in demo mode. `host` is the name as
 * configured, shown to the administrator who configured it.
 */
export function assertOutboundAllowedInDemo(host: string): void {
  if (demo) throw new DemoOutboundRefusedError(host);
}

/** The host of a URL for the refusal, or the raw text when it does not parse. */
export function hostOf(rawUrl: string | URL): string {
  try {
    return new URL(String(rawUrl)).hostname || String(rawUrl);
  } catch {
    return String(rawUrl);
  }
}
