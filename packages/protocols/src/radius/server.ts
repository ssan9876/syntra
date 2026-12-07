/**
 * A RADIUS authentication listener over UDP (RFC 2865).
 *
 * It knows the protocol and nothing about Syntra. Which clients exist, and
 * what to answer, come from a `RadiusBackend`; this module decodes datagrams,
 * finds the client by source address, authenticates the packet with that
 * client's secret, decrypts a PAP password, detects retransmissions and signs
 * the response.
 *
 * Nothing is answered unless the packet authenticated: an unknown source, a
 * malformed datagram, or a request without a valid Message-Authenticator is
 * dropped without a reply, and logged at most once a minute per address.
 */
import dgram from 'node:dgram';
import net from 'node:net';
import {
  Attr,
  RadiusCode,
  RadiusDecodeError,
  VENDOR_MICROSOFT,
  attribute,
  decodePacket,
  decryptUserPassword,
  encodeResponse,
  ipv4Text,
  textAttribute,
  vendorIds,
  verifyRequestMessageAuthenticator,
  type RadiusAttribute,
  type RadiusPacket,
} from './packet.js';

export type RadiusAuthMethod = 'pap' | 'chap' | 'mschap' | 'eap' | 'none';

export interface RadiusClientMatch<C> {
  client: C;
  secret: Buffer;
}

export interface RadiusRequestContext<C> {
  client: C;
  packet: RadiusPacket;
  remoteAddress: string;
  remotePort: number;
  userName: string | null;
  /** The PAP password, decrypted. Null when the request carries no User-Password. */
  password: Buffer | null;
  state: Buffer | null;
  method: RadiusAuthMethod;
  nasIdentifier: string | null;
  nasIpAddress: string | null;
  callingStationId: string | null;
  calledStationId: string | null;
}

export interface RadiusReply {
  code: typeof RadiusCode.accessAccept | typeof RadiusCode.accessReject | typeof RadiusCode.accessChallenge;
  attributes: RadiusAttribute[];
}

export interface RadiusBackend<C> {
  /**
   * The clients whose address range holds `address`, most specific first.
   * The first whose secret verifies the packet's Message-Authenticator is the
   * client.
   */
  clientsFor(address: string): Promise<RadiusClientMatch<C>[]>;
  /** Log fields naming a client: ids, never the secret. */
  describe(client: C): Record<string, unknown>;
  /** The answer to an authenticated Access-Request, or null to drop it. */
  authenticate(request: RadiusRequestContext<C>): Promise<RadiusReply | null>;
}

export interface RadiusLog {
  (level: 'info' | 'warn' | 'error', fields: Record<string, unknown>, message: string): void;
}

export interface RadiusServerOptions<C> {
  backend: RadiusBackend<C>;
  log?: RadiusLog;
  /** How long an answered request is remembered, to replay its response to a retransmission. */
  duplicateWindowMs?: number;
  maxRememberedRequests?: number;
  /** Requests being decided at once, in total and from one address. Beyond them, requests are dropped. */
  maxInFlight?: number;
  maxInFlightPerAddress?: number;
  /** Candidate clients tried for one packet. */
  maxCandidates?: number;
  /** A rate-limited log line repeats at most this often for one key. */
  logIntervalMs?: number;
  now?: () => number;
}

const DEFAULTS = {
  duplicateWindowMs: 30_000,
  maxRememberedRequests: 20_000,
  maxInFlight: 2048,
  maxInFlightPerAddress: 256,
  maxCandidates: 8,
  logIntervalMs: 60_000,
};

interface Remembered {
  at: number;
  /** Null while the request is being decided, or when it was dropped. */
  response: Buffer | null;
}

/** `::ffff:192.0.2.1` is 192.0.2.1. */
export function plainAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped ? mapped[1]! : address;
}

function methodOf(packet: RadiusPacket): RadiusAuthMethod {
  if (attribute(packet, Attr.eapMessage)) return 'eap';
  if (attribute(packet, Attr.chapPassword)) return 'chap';
  if (vendorIds(packet).includes(VENDOR_MICROSOFT)) return 'mschap';
  if (attribute(packet, Attr.userPassword)) return 'pap';
  return 'none';
}

export class RadiusServer<C> {
  private readonly options: RadiusServerOptions<C> & typeof DEFAULTS & { now: () => number };
  private socket: dgram.Socket | null = null;
  private readonly remembered = new Map<string, Remembered>();
  private readonly inFlightPerAddress = new Map<string, number>();
  private inFlight = 0;
  private readonly lastLogged = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();

  constructor(options: RadiusServerOptions<C>) {
    const defined = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
    this.options = { ...DEFAULTS, now: Date.now, ...defined } as RadiusServerOptions<C> & typeof DEFAULTS & { now: () => number };
  }

  /** Binds the UDP socket. Resolves with the port, so 0 picks a free one. */
  async listen(port: number, host: string): Promise<number> {
    const socket = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4', reuseAddr: false });
    socket.on('message', (msg, rinfo) => this.receive(msg, rinfo));
    socket.on('error', (err) => this.log('error', { err: err.message }, 'radius socket error'));
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(port, host, () => {
        socket.off('error', reject);
        resolve();
      });
    });
    this.socket = socket;
    return socket.address().port;
  }

  get listening(): boolean {
    return this.socket !== null;
  }

  /** Stops receiving and waits for requests being decided. */
  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (socket) await new Promise<void>((resolve) => socket.close(() => resolve()));
    await Promise.allSettled([...this.pending]);
  }

  private log(level: 'info' | 'warn' | 'error', fields: Record<string, unknown>, message: string): void {
    this.options.log?.(level, fields, message);
  }

  /** At most one line per key per interval. */
  private logLimited(key: string, level: 'info' | 'warn', fields: Record<string, unknown>, message: string): void {
    const now = this.options.now();
    const last = this.lastLogged.get(key);
    if (last !== undefined && now - last < this.options.logIntervalMs) return;
    this.lastLogged.set(key, now);
    if (this.lastLogged.size > 10_000) {
      for (const [k, at] of this.lastLogged) if (now - at >= this.options.logIntervalMs) this.lastLogged.delete(k);
    }
    this.log(level, fields, message);
  }

  private forget(now: number): void {
    // Insertion order is age order: everything before the first fresh entry is stale.
    for (const [key, entry] of this.remembered) {
      if (now - entry.at < this.options.duplicateWindowMs) break;
      this.remembered.delete(key);
    }
    while (this.remembered.size >= this.options.maxRememberedRequests) {
      const oldest = this.remembered.keys().next().value;
      if (oldest === undefined) break;
      this.remembered.delete(oldest);
    }
  }

  private send(response: Buffer, port: number, address: string): void {
    this.socket?.send(response, port, address, (err) => {
      if (err) this.log('warn', { remoteAddress: address, err: err.message }, 'radius reply failed: send error');
    });
  }

  private receive(datagram: Buffer, rinfo: dgram.RemoteInfo): void {
    const task = this.handle(datagram, rinfo).catch((err: unknown) => {
      this.log('error', { remoteAddress: plainAddress(rinfo.address), err: err instanceof Error ? err.message : String(err) }, 'radius request failed: internal error');
    });
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  private async handle(datagram: Buffer, rinfo: dgram.RemoteInfo): Promise<void> {
    const address = plainAddress(rinfo.address);
    const now = this.options.now();
    this.forget(now);

    let packet: RadiusPacket;
    try {
      packet = decodePacket(datagram);
    } catch (err) {
      if (!(err instanceof RadiusDecodeError)) throw err;
      this.logLimited(`malformed|${address}`, 'info', { remoteAddress: address, cause: err.message }, 'radius request dropped: malformed packet');
      return;
    }
    if (packet.code !== RadiusCode.accessRequest && packet.code !== RadiusCode.statusServer) {
      this.logLimited(`code|${address}`, 'info', { remoteAddress: address, code: packet.code }, 'radius request dropped: not an Access-Request');
      return;
    }

    const key = `${address}|${rinfo.port}|${packet.identifier}|${packet.authenticator.toString('hex')}`;
    const seen = this.remembered.get(key);
    if (seen && now - seen.at < this.options.duplicateWindowMs) {
      // A retransmission: the same answer again, or nothing while it is decided.
      if (seen.response) this.send(seen.response, rinfo.port, rinfo.address);
      return;
    }

    const candidates = (await this.options.backend.clientsFor(address)).slice(0, this.options.maxCandidates);
    if (candidates.length === 0) {
      this.logLimited(`unknown|${address}`, 'warn', { remoteAddress: address }, 'radius request dropped: unknown client address');
      return;
    }
    if (!attribute(packet, Attr.messageAuthenticator)) {
      this.logLimited(
        `no-ma|${address}`,
        'warn',
        { remoteAddress: address, ...this.options.backend.describe(candidates[0]!.client) },
        'radius request dropped: no Message-Authenticator. Turn it on in the client',
      );
      return;
    }
    const match = candidates.find((c) => verifyRequestMessageAuthenticator(packet, c.secret));
    if (!match) {
      this.logLimited(
        `bad-ma|${address}`,
        'warn',
        { remoteAddress: address, ...this.options.backend.describe(candidates[0]!.client) },
        'radius request dropped: Message-Authenticator does not verify, shared secret differs',
      );
      return;
    }

    // Authenticated from here on.
    const entry: Remembered = { at: now, response: null };
    this.remembered.set(key, entry);

    if (packet.code === RadiusCode.statusServer) {
      // RFC 5997: a Status-Server is answered Access-Accept, and decides nothing.
      entry.response = encodeResponse(packet, RadiusCode.accessAccept, [], match.secret);
      this.send(entry.response, rinfo.port, rinfo.address);
      return;
    }

    const perAddress = this.inFlightPerAddress.get(address) ?? 0;
    if (this.inFlight >= this.options.maxInFlight || perAddress >= this.options.maxInFlightPerAddress) {
      this.remembered.delete(key);
      this.logLimited(`busy|${address}`, 'warn', { remoteAddress: address, ...this.options.backend.describe(match.client) }, 'radius request dropped: too many requests in progress');
      return;
    }
    this.inFlight += 1;
    this.inFlightPerAddress.set(address, perAddress + 1);
    try {
      const hidden = attribute(packet, Attr.userPassword);
      const reply = await this.options.backend.authenticate({
        client: match.client,
        packet,
        remoteAddress: address,
        remotePort: rinfo.port,
        userName: textAttribute(packet, Attr.userName),
        password: hidden ? decryptUserPassword(hidden, match.secret, packet.authenticator) : null,
        state: attribute(packet, Attr.state),
        method: methodOf(packet),
        nasIdentifier: textAttribute(packet, Attr.nasIdentifier),
        nasIpAddress: ipv4Text(attribute(packet, Attr.nasIpAddress)),
        callingStationId: textAttribute(packet, Attr.callingStationId),
        calledStationId: textAttribute(packet, Attr.calledStationId),
      });
      if (!reply) return;
      entry.response = encodeResponse(packet, reply.code, reply.attributes, match.secret);
      this.send(entry.response, rinfo.port, rinfo.address);
    } catch (err) {
      // Let a retransmission try again.
      this.remembered.delete(key);
      throw err;
    } finally {
      this.inFlight -= 1;
      const left = (this.inFlightPerAddress.get(address) ?? 1) - 1;
      if (left <= 0) this.inFlightPerAddress.delete(address);
      else this.inFlightPerAddress.set(address, left);
    }
  }
}
