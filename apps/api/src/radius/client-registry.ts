import type { RadiusClientRoute } from '@syntra/core';
import { cidrContains, parseCidr, type Cidr, type RadiusClientMatch } from '@syntra/protocols/radius';

/** A RADIUS client as the listener knows it. Never logged with its secret. */
export interface RadiusClientEntry {
  tenantId: string;
  applicationId: string;
  clientId: string;
  name: string;
}

interface Loaded {
  entry: RadiusClientEntry;
  cidr: Cidr;
  secret: Buffer;
  secretSetAt: number;
}

/**
 * Every RADIUS client in the installation, by address range, with its
 * shared secret unsealed. Reloaded every `ttlMs`, and at most every
 * `missRefreshMs` when an address matches nothing, so a client just added
 * works at once. A secret is unsealed again only when it changed.
 */
export class RadiusClientRegistry {
  private clients: Loaded[] = [];
  private loadedAt = 0;
  private lastMissRefresh = 0;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly load: () => Promise<RadiusClientRoute[]>,
    private readonly unseal: (route: RadiusClientRoute) => Promise<string | null>,
    private readonly onProblem: (route: RadiusClientRoute, cause: string) => void,
    private readonly ttlMs = 30_000,
    private readonly missRefreshMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  private async refresh(): Promise<void> {
    this.loading ??= (async () => {
      const routes = await this.load();
      const previous = new Map(this.clients.map((c) => [c.entry.clientId, c]));
      const next: Loaded[] = [];
      for (const route of routes) {
        const cidr = parseCidr(route.address);
        if (!cidr) {
          this.onProblem(route, 'stored address is not an address or range');
          continue;
        }
        const known = previous.get(route.clientId);
        let secret = known && known.secretSetAt === route.secretSetAt.getTime() ? known.secret : null;
        if (!secret) {
          const plain = await this.unseal(route).catch((err: unknown) => {
            this.onProblem(route, `shared secret could not be unsealed: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          });
          if (plain === null) continue;
          secret = Buffer.from(plain, 'utf8');
        }
        next.push({
          entry: { tenantId: route.tenantId, applicationId: route.applicationId, clientId: route.clientId, name: route.name },
          cidr,
          secret,
          secretSetAt: route.secretSetAt.getTime(),
        });
      }
      // Most specific range first.
      next.sort((a, b) => b.cidr.prefix - a.cidr.prefix);
      this.clients = next;
      this.loadedAt = this.now();
    })().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private match(address: string): RadiusClientMatch<RadiusClientEntry>[] {
    return this.clients.filter((c) => cidrContains(c.cidr, address)).map((c) => ({ client: c.entry, secret: c.secret }));
  }

  async clientsFor(address: string): Promise<RadiusClientMatch<RadiusClientEntry>[]> {
    if (this.now() - this.loadedAt > this.ttlMs) await this.refresh();
    let found = this.match(address);
    if (found.length === 0 && this.now() - this.lastMissRefresh > this.missRefreshMs) {
      this.lastMissRefresh = this.now();
      await this.refresh();
      found = this.match(address);
    }
    return found;
  }

  /** How many clients are loaded, for the start-up log line. */
  async count(): Promise<number> {
    await this.refresh();
    return this.clients.length;
  }
}
