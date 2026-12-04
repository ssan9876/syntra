import { readFileSync } from 'node:fs';

/**
 * The LDAP listener's own settings, read from the environment.
 *
 *   LDAP_PORT                   plain LDAP with StartTLS, default 389; `off` disables it
 *   LDAPS_PORT                  LDAPS, default 636; `off` disables it
 *   LDAP_HOST                   address to listen on, default 0.0.0.0
 *   TLS_CERT_FILE, TLS_KEY_FILE PEM certificate chain and key
 *   LDAP_ALLOW_PLAINTEXT_BIND   `true` accepts a password bind without TLS
 */
export interface LdapListenerConfig {
  host: string;
  plainPort: number | null;
  tlsPort: number | null;
  tls: { cert: string; key: string } | null;
  allowPlaintextBind: boolean;
}

export class LdapConfigProblem extends Error {
  constructor(
    readonly variable: string,
    message: string,
  ) {
    super(message);
    this.name = 'LdapConfigProblem';
  }
}

function port(env: Record<string, string | undefined>, name: string, fallback: number): number | null {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (raw.toLowerCase() === 'off') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new LdapConfigProblem(name, `${name} must be a port number or "off", not "${raw}".`);
  return n;
}

export function parseLdapListenerConfig(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): LdapListenerConfig {
  const certFile = env.TLS_CERT_FILE?.trim() || null;
  const keyFile = env.TLS_KEY_FILE?.trim() || null;
  if ((certFile === null) !== (keyFile === null)) {
    throw new LdapConfigProblem(certFile ? 'TLS_KEY_FILE' : 'TLS_CERT_FILE', 'Set both TLS_CERT_FILE and TLS_KEY_FILE, or neither.');
  }
  const read = (variable: string, path: string): string => {
    try {
      return readFile(path);
    } catch (err) {
      throw new LdapConfigProblem(variable, `${variable} ${path} could not be read: ${(err as Error).message}`);
    }
  };
  const tls = certFile && keyFile ? { cert: read('TLS_CERT_FILE', certFile), key: read('TLS_KEY_FILE', keyFile) } : null;

  let tlsPort = port(env, 'LDAPS_PORT', 636);
  if (!tls) tlsPort = null;
  const plainPort = port(env, 'LDAP_PORT', 389);
  if (plainPort === null && tlsPort === null) {
    throw new LdapConfigProblem('LDAP_PORT', 'No LDAP port is enabled. Set TLS_CERT_FILE and TLS_KEY_FILE, or LDAP_PORT.');
  }
  return {
    host: env.LDAP_HOST?.trim() || '0.0.0.0',
    plainPort,
    tlsPort,
    tls,
    allowPlaintextBind: env.LDAP_ALLOW_PLAINTEXT_BIND?.trim().toLowerCase() === 'true',
  };
}
