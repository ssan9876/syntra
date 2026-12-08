/**
 * The RADIUS listener's own settings, read from the environment.
 *
 *   RADIUS_PORT                  UDP port for Access-Requests, default 1812
 *   RADIUS_HOST                  address to listen on, default 0.0.0.0
 *   RADIUS_HEALTH_PORT           TCP port that accepts connections while the
 *                                listener is up, for container health checks;
 *                                default off
 *   RADIUS_RATE_LIMIT_MAX        requests a minute from one client address,
 *                                default 600
 *   RADIUS_RATE_LIMIT_TENANT_MAX requests a minute for one tenant, default ten
 *                                times that
 *
 * The limits are the listener's own, not AUTH_RATE_LIMIT_MAX: a VPN gateway
 * sends every person's sign-in from one address.
 */
export interface RadiusListenerConfig {
  host: string;
  port: number;
  healthPort: number | null;
  limits: { perAddress: number; perTenant: number };
}

export class RadiusConfigProblem extends Error {
  constructor(
    readonly variable: string,
    message: string,
  ) {
    super(message);
    this.name = 'RadiusConfigProblem';
  }
}

function port(env: Record<string, string | undefined>, name: string, fallback: number | null): number | null {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (raw.toLowerCase() === 'off' && fallback === null) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new RadiusConfigProblem(name, `${name} must be a port number${fallback === null ? ' or "off"' : ''}, not "${raw}".`);
  }
  return n;
}

function positive(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new RadiusConfigProblem(name, `${name} must be a whole number above 0, not "${raw}".`);
  return n;
}

export function parseRadiusListenerConfig(env: Record<string, string | undefined>): RadiusListenerConfig {
  const perAddress = positive(env, 'RADIUS_RATE_LIMIT_MAX', 600);
  return {
    host: env.RADIUS_HOST?.trim() || '0.0.0.0',
    port: port(env, 'RADIUS_PORT', 1812)!,
    healthPort: port(env, 'RADIUS_HEALTH_PORT', null),
    limits: { perAddress, perTenant: positive(env, 'RADIUS_RATE_LIMIT_TENANT_MAX', perAddress * 10) },
  };
}
