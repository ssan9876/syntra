import type { LdapApplicationRoute } from '@syntra/core';
import { DnError, depthBelow, normalizeRdns, parseDn, type Rdn } from '@syntra/protocols/ldap';

/**
 * Which LDAP application, and so which tenant, a bind DN is for.
 *
 * A bind DN is `uid=<login>,ou=people,<base DN>` for a person and
 * `uid=<login>,ou=services,<base DN>` for a service account. The application
 * is the one whose base DN is the LONGEST suffix of the bind DN, so
 * `dc=crm,dc=acme,dc=syntra` and `dc=acme,dc=syntra` can both exist and each
 * keeps its own people. Base DNs are unique across the installation, so a DN
 * never names two applications.
 */
export interface BindTarget {
  route: LdapApplicationRoute;
  login: string;
  accountKind: 'person' | 'service';
}

interface ParsedRoute {
  route: LdapApplicationRoute;
  rdns: Rdn[];
}

export class LdapAppRouter {
  private routes: ParsedRoute[] = [];
  private loadedAt = 0;
  private lastMissRefresh = 0;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly load: () => Promise<LdapApplicationRoute[]>,
    private readonly ttlMs = 30_000,
    /** How often a DN that matched nothing may trigger a reload. */
    private readonly missRefreshMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  private async refresh(): Promise<void> {
    this.loading ??= this.load()
      .then((routes) => {
        const parsed: ParsedRoute[] = [];
        for (const route of routes) {
          try {
            parsed.push({ route, rdns: normalizeRdns(parseDn(route.baseDnNormalized)) });
          } catch {
            // A stored DN that no longer parses routes nothing.
          }
        }
        this.routes = parsed;
        this.loadedAt = this.now();
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  private match(rdns: Rdn[]): { parsed: ParsedRoute; depth: number } | null {
    let best: { parsed: ParsedRoute; depth: number } | null = null;
    for (const parsed of this.routes) {
      const depth = depthBelow(rdns, parsed.rdns);
      if (depth < 0) continue;
      if (!best || parsed.rdns.length > best.parsed.rdns.length) best = { parsed, depth };
    }
    return best;
  }

  /** The application for a base DN or any DN under it. */
  async routeFor(dn: string): Promise<LdapApplicationRoute | null> {
    let rdns: Rdn[];
    try {
      rdns = normalizeRdns(parseDn(dn));
    } catch (err) {
      if (err instanceof DnError) return null;
      throw err;
    }
    if (this.now() - this.loadedAt > this.ttlMs) await this.refresh();
    let found = this.match(rdns);
    if (!found && this.now() - this.lastMissRefresh > this.missRefreshMs) {
      // A newly created application should work at once, not after the TTL.
      this.lastMissRefresh = this.now();
      await this.refresh();
      found = this.match(rdns);
    }
    return found?.parsed.route ?? null;
  }

  /** The bind target named by a DN, or null when it names none. */
  async bindTarget(dn: string): Promise<BindTarget | null> {
    let raw: Rdn[];
    try {
      raw = parseDn(dn);
    } catch (err) {
      if (err instanceof DnError) return null;
      throw err;
    }
    const route = await this.routeFor(dn);
    if (!route) return null;
    const rdns = normalizeRdns(raw);
    const depth = depthBelow(rdns, normalizeRdns(parseDn(route.baseDnNormalized)));
    if (depth !== 2) return null;
    const [leaf, container] = [raw[0]!, rdns[1]!];
    if (leaf.length !== 1 || leaf[0]!.type !== 'uid' || container.length !== 1 || container[0]!.type !== 'ou') return null;
    const ouName = container[0]!.value;
    if (ouName !== 'people' && ouName !== 'services') return null;
    return { route, login: leaf[0]!.value, accountKind: ouName === 'people' ? 'person' : 'service' };
  }
}
