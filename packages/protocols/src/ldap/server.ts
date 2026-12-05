/**
 * A read-only LDAPv3 listener: LDAPS, and StartTLS on plain LDAP.
 *
 * It knows the protocol and nothing about Syntra. Who may bind and what a
 * bound connection can see come from an `LdapBackend`; this module frames
 * bytes, decodes requests, applies scope, filter, size limit and paging, and
 * enforces the connection's limits and timeouts.
 *
 * One connection runs one operation at a time, in the order received. Abandon
 * and Unbind are acted on when they arrive, so a long search can be stopped.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import { BerError } from './ber.js';
import { DnError, normalizeRdns, parseDn, depthBelow, type Rdn } from './dn.js';
import { matchesFilter, prepareEntry, selectAttributes, type DirectoryEntry } from './entry.js';
import { MessageFramer } from './framer.js';
import {
  LdapProtocolError,
  OID_PAGED_RESULTS,
  OID_START_TLS,
  OID_WHO_AM_I,
  Op,
  ResultCode,
  Scope,
  decodeMessage,
  decodePagedResults,
  encodeEntry,
  encodeExtendedResponse,
  encodeNoticeOfDisconnection,
  encodePagedResultsValue,
  encodeResult,
  type Control,
  type LdapMessage,
  type ResultInput,
  type SearchRequest,
} from './protocol.js';

export interface LdapConnectionInfo {
  /** Random, for log lines. */
  id: string;
  remoteAddress: string | null;
  /** TLS is up: LDAPS, or after StartTLS. */
  secure: boolean;
}

export type LdapBindResult<I> =
  | { ok: true; identity: I }
  | { ok: false; code: number; message: string };

export interface LdapBackend<I> {
  /** A simple bind with a non-empty name and password. */
  bind(conn: LdapConnectionInfo, name: string, password: string): Promise<LdapBindResult<I>>;
  /**
   * Every entry the identity may see, the naming context's own entry
   * included. Scope, filter and limits are applied by the server.
   */
  entries(conn: LdapConnectionInfo, identity: I): Promise<DirectoryEntry[]>;
  /** The naming context(s) the identity's entries live under. */
  namingContexts(identity: I): string[];
  /**
   * Whether the bind still holds, asked before every search. False closes the
   * connection after answering the search insufficientAccessRights.
   */
  stillBound?(conn: LdapConnectionInfo, identity: I): Promise<boolean>;
}

export interface LdapLog {
  (level: 'info' | 'warn' | 'error', fields: Record<string, unknown>, message: string): void;
}

export interface LdapServerOptions<I> {
  backend: LdapBackend<I>;
  /** PEM key and certificate. Without them LDAPS and StartTLS are unavailable. */
  tls?: { key: string | Buffer; cert: string | Buffer } | null;
  /**
   * Refuse a password bind on a connection without TLS. On by default: a
   * password sent in the clear is a password given away.
   */
  requireTlsForBind?: boolean;
  maxMessageBytes?: number;
  /** A connection that sends nothing for this long is closed. */
  idleTimeoutMs?: number;
  /** A message whose first byte has arrived must be complete within this. */
  messageTimeoutMs?: number;
  tlsHandshakeTimeoutMs?: number;
  /** Ceiling on one operation; a search running longer ends timeLimitExceeded. */
  operationTimeoutMs?: number;
  maxConnections?: number;
  maxConnectionsPerAddress?: number;
  /** Requests queued behind the running one before the connection is closed. */
  maxQueuedRequests?: number;
  /** Entries one unpaged search may return, whatever sizeLimit the client asks. */
  maxSearchEntries?: number;
  log?: LdapLog;
}

const DEFAULTS = {
  requireTlsForBind: true,
  maxMessageBytes: 256 * 1024,
  idleTimeoutMs: 5 * 60_000,
  messageTimeoutMs: 30_000,
  tlsHandshakeTimeoutMs: 10_000,
  operationTimeoutMs: 30_000,
  maxConnections: 1024,
  maxConnectionsPerAddress: 64,
  maxQueuedRequests: 32,
  maxSearchEntries: 1000,
};

const SUPPORTED_CONTROLS = [OID_PAGED_RESULTS];
const SUPPORTED_EXTENSIONS = [OID_START_TLS, OID_WHO_AM_I];
const MAX_PAGED_SEARCHES = 8;

class OperationTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new OperationTimeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class LdapServer<I> {
  private readonly options: LdapServerOptions<I> & typeof DEFAULTS;
  private readonly secureContext: tls.SecureContext | null;
  private readonly servers: net.Server[] = [];
  private readonly connections = new Set<Connection<I>>();
  private readonly perAddress = new Map<string, number>();

  constructor(options: LdapServerOptions<I>) {
    this.options = { ...DEFAULTS, ...stripUndefined(options) } as LdapServerOptions<I> & typeof DEFAULTS;
    this.secureContext = options.tls ? tls.createSecureContext({ key: options.tls.key, cert: options.tls.cert }) : null;
  }

  get tlsAvailable(): boolean {
    return this.secureContext !== null;
  }

  /** Plain LDAP, upgradable with StartTLS. Resolves with the bound port. */
  listenPlain(port: number, host = '0.0.0.0'): Promise<number> {
    const server = net.createServer((socket) => this.accept(socket, false));
    return this.listen(server, port, host);
  }

  /** LDAPS. */
  listenTls(port: number, host = '0.0.0.0'): Promise<number> {
    const material = this.options.tls;
    if (!material) return Promise.reject(new Error('LDAPS needs a key and certificate'));
    const server = tls.createServer({
      key: material.key,
      cert: material.cert,
      handshakeTimeout: this.options.tlsHandshakeTimeoutMs,
      minVersion: 'TLSv1.2',
    });
    server.on('secureConnection', (socket) => this.accept(socket, true));
    server.on('tlsClientError', (err, socket) => {
      this.options.log?.('warn', { remoteAddress: socket.remoteAddress ?? null, err: err.message }, 'ldap tls handshake failed');
      socket.destroy();
    });
    return this.listen(server, port, host);
  }

  private listen(server: net.Server, port: number, host: string): Promise<number> {
    this.servers.push(server);
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : port);
      });
    });
  }

  /** Stops accepting, and closes every open connection. */
  async close(): Promise<void> {
    for (const conn of this.connections) conn.destroy();
    await Promise.all(
      this.servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    );
  }

  private accept(socket: net.Socket | tls.TLSSocket, secure: boolean): void {
    const address = socket.remoteAddress ?? 'unknown';
    const count = this.perAddress.get(address) ?? 0;
    if (this.connections.size >= this.options.maxConnections || count >= this.options.maxConnectionsPerAddress) {
      this.options.log?.('warn', { remoteAddress: address }, 'ldap connection refused: too many connections');
      socket.destroy();
      return;
    }
    this.perAddress.set(address, count + 1);
    const conn = new Connection<I>(socket, secure, this.options, this.secureContext, () => {
      this.connections.delete(conn);
      const left = (this.perAddress.get(address) ?? 1) - 1;
      if (left <= 0) this.perAddress.delete(address);
      else this.perAddress.set(address, left);
    });
    this.connections.add(conn);
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

interface PagedState {
  key: string;
  offset: number;
}

class Connection<I> {
  private stream: Duplex;
  private readonly info: LdapConnectionInfo;
  private readonly framer: MessageFramer;
  private identity: I | null = null;
  /** The DN of the current bind, for "Who am I?". Empty while anonymous. */
  private boundDn = '';
  private readonly queue: LdapMessage[] = [];
  private running: number | null = null;
  private readonly abandoned = new Set<number>();
  private readonly paged = new Map<string, PagedState>();
  private messageTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private upgrading = false;
  private readonly onData = (chunk: Buffer) => this.receive(chunk);

  constructor(
    socket: Duplex & { remoteAddress?: string | undefined; setTimeout(ms: number): unknown },
    secure: boolean,
    private readonly options: LdapServerOptions<I> & typeof DEFAULTS,
    private readonly secureContext: tls.SecureContext | null,
    private readonly onClose: () => void,
  ) {
    this.stream = socket;
    this.info = { id: randomUUID(), remoteAddress: socket.remoteAddress ?? null, secure };
    this.framer = new MessageFramer(options.maxMessageBytes);
    this.attach(socket);
  }

  private attach(socket: Duplex & { setTimeout?(ms: number): unknown }): void {
    socket.on('data', this.onData);
    socket.on('error', () => this.destroy());
    socket.on('close', () => this.destroy());
    socket.setTimeout?.(this.options.idleTimeoutMs);
    socket.on('timeout', () => this.destroy());
  }

  private log(level: 'info' | 'warn' | 'error', message: string, fields: Record<string, unknown> = {}): void {
    this.options.log?.(level, { connectionId: this.info.id, remoteAddress: this.info.remoteAddress, ...fields }, message);
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.queue.length = 0;
    this.paged.clear();
    this.stream.destroy();
    this.onClose();
  }

  /** Tells the client why, then closes. */
  private disconnect(code: number, text: string): void {
    if (this.closed) return;
    try {
      this.stream.write(encodeNoticeOfDisconnection(code, text));
    } catch {
      // The connection is going either way.
    }
    this.stream.end();
    // A client that never reads must not hold the socket open.
    const stream = this.stream;
    setTimeout(() => stream.destroy(), 1000).unref();
    this.closed = true;
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.queue.length = 0;
    this.onClose();
  }

  private receive(chunk: Buffer): void {
    if (this.closed || this.upgrading) return;
    let messages: Buffer[];
    try {
      messages = this.framer.push(chunk);
    } catch (err) {
      this.log('warn', 'ldap connection closed: malformed message', { err: (err as Error).message });
      this.disconnect(ResultCode.protocolError, 'Malformed message.');
      return;
    }
    this.armMessageTimer();

    for (const raw of messages) {
      let message: LdapMessage;
      try {
        message = decodeMessage(raw);
      } catch (err) {
        this.log('warn', 'ldap connection closed: malformed message', { err: (err as Error).message });
        if (err instanceof LdapProtocolError && err.messageId !== null) {
          this.disconnect(ResultCode.protocolError, 'Unsupported operation.');
        } else {
          this.disconnect(ResultCode.protocolError, 'Malformed message.');
        }
        return;
      }
      const request = message.request;
      if (request.op === 'unbind') {
        this.stream.end();
        this.destroy();
        return;
      }
      if (request.op === 'abandon') {
        // Only an operation that is running or queued can be abandoned, so
        // the set cannot be grown by abandoning ids that never existed.
        const target = request.targetId;
        if (this.running === target || this.queue.some((m) => m.messageId === target)) this.abandoned.add(target);
        continue;
      }
      if (this.queue.length >= this.options.maxQueuedRequests) {
        this.log('warn', 'ldap connection closed: too many queued requests');
        this.disconnect(ResultCode.busy, 'Too many outstanding requests.');
        return;
      }
      this.queue.push(message);
    }
    void this.drain();
  }

  /** A partial message that never completes is a slow-loris; close it. */
  private armMessageTimer(): void {
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.messageTimer = null;
    if (!this.framer.pending) return;
    this.messageTimer = setTimeout(() => {
      this.log('warn', 'ldap connection closed: incomplete message timed out');
      this.destroy();
    }, this.options.messageTimeoutMs);
    this.messageTimer.unref();
  }

  private async drain(): Promise<void> {
    if (this.running !== null) return;
    while (!this.closed && this.queue.length > 0) {
      const message = this.queue.shift()!;
      this.running = message.messageId;
      try {
        if (!this.abandoned.has(message.messageId)) await this.handle(message);
      } catch (err) {
        this.log('error', 'ldap operation failed: unexpected error', { err: (err as Error).message });
        this.disconnect(ResultCode.other, 'Internal error.');
      } finally {
        this.abandoned.delete(message.messageId);
        this.running = null;
      }
    }
  }

  private send(buf: Buffer): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      if (this.stream.write(buf)) resolve();
      else this.stream.once('drain', () => resolve());
    });
  }

  private reply(id: number, tag: number, result: ResultInput, controls: Control[] = []): Promise<void> {
    return this.send(encodeResult(id, tag, result, controls));
  }

  private async handle(message: LdapMessage): Promise<void> {
    const { messageId: id, request, controls } = message;

    const unknownCritical = controls.find(
      (c) => c.critical && !(request.op === 'search' && c.type === OID_PAGED_RESULTS),
    );
    if (unknownCritical && request.op !== 'extended') {
      const tag = responseTagFor(message);
      await this.reply(id, tag, { code: ResultCode.unavailableCriticalExtension, message: `Control ${unknownCritical.type} is not supported.` });
      return;
    }

    switch (request.op) {
      case 'bind':
        return this.bind(id, request);
      case 'search':
        return this.search(id, request.search, controls);
      case 'extended':
        return this.extended(id, request.name);
      case 'refused':
        return this.reply(id, request.responseTag, {
          code: ResultCode.unwillingToPerform,
          message: 'This directory is read-only.',
        });
      default:
        return;
    }
  }

  private async bind(
    id: number,
    request: Extract<LdapMessage['request'], { op: 'bind' }>,
  ): Promise<void> {
    // A bind, successful or not, starts from anonymous (RFC 4513 section 5).
    this.identity = null;
    this.paged.clear();
    const fail = (code: number, message: string) => this.reply(id, Op.bindResponse, { code, message });

    if (request.version !== 3) return fail(ResultCode.protocolError, 'Only LDAPv3 is supported.');
    if (request.auth.kind !== 'simple') return fail(ResultCode.authMethodNotSupported, 'Only simple bind is supported.');

    const name = request.name;
    const password = request.auth.password.toString('utf8');
    if (name === '' && password === '') return this.reply(id, Op.bindResponse, { code: ResultCode.success });
    if (name === '') return fail(ResultCode.invalidCredentials, 'Invalid credentials.');
    // An empty password is an "unauthenticated bind", which many directories
    // have accepted as anonymous and many applications have read as success.
    if (password === '') return fail(ResultCode.unwillingToPerform, 'Unauthenticated bind is not allowed.');
    if (!this.info.secure && this.options.requireTlsForBind) {
      return fail(ResultCode.confidentialityRequired, 'Use LDAPS or StartTLS before binding.');
    }

    let result: LdapBindResult<I>;
    try {
      result = await withTimeout(this.options.backend.bind(this.info, name, password), this.options.operationTimeoutMs);
    } catch (err) {
      if (err instanceof OperationTimeout) return fail(ResultCode.busy, 'Bind timed out.');
      this.log('error', 'ldap bind failed: unexpected error', { err: (err as Error).message });
      return fail(ResultCode.unavailable, 'Bind could not be completed.');
    }
    if (!result.ok) return fail(result.code, result.message);
    this.identity = result.identity;
    this.boundDn = name;
    return this.reply(id, Op.bindResponse, { code: ResultCode.success });
  }

  private async extended(id: number, name: string): Promise<void> {
    if (name === OID_WHO_AM_I) {
      // Anonymous is the empty authzId (RFC 4532 section 2).
      const authzId = this.identity === null ? '' : `dn:${this.boundDn}`;
      await this.send(encodeExtendedResponse(id, { code: ResultCode.success }, null, authzId));
      return;
    }
    if (name !== OID_START_TLS) {
      await this.send(encodeExtendedResponse(id, { code: ResultCode.protocolError, message: `Extended operation ${name} is not supported.` }, null));
      return;
    }
    if (this.info.secure) {
      await this.send(encodeExtendedResponse(id, { code: ResultCode.operationsError, message: 'TLS is already active.' }, OID_START_TLS));
      return;
    }
    if (!this.secureContext) {
      await this.send(encodeExtendedResponse(id, { code: ResultCode.unavailable, message: 'TLS is not configured.' }, OID_START_TLS));
      return;
    }
    if (this.queue.length > 0 || this.framer.pending) {
      await this.send(encodeExtendedResponse(id, { code: ResultCode.operationsError, message: 'Requests are outstanding.' }, OID_START_TLS));
      return;
    }
    // Stop reading plaintext before the response goes out: whatever the
    // client sends next is the TLS handshake.
    this.upgrading = true;
    const plain = this.stream as net.Socket;
    plain.off('data', this.onData);
    plain.pause();
    await this.send(encodeExtendedResponse(id, { code: ResultCode.success }, OID_START_TLS));

    const secure = new tls.TLSSocket(plain, {
      isServer: true,
      secureContext: this.secureContext,
      minVersion: 'TLSv1.2',
    } as tls.TLSSocketOptions);
    const handshake = setTimeout(() => {
      this.log('warn', 'ldap starttls failed: handshake timed out');
      this.destroy();
    }, this.options.tlsHandshakeTimeoutMs);
    handshake.unref();
    secure.once('secure', () => {
      clearTimeout(handshake);
      this.info.secure = true;
      // A bind made in the clear does not carry over (RFC 4513 section 3.1.3
      // leaves it to the server; starting anonymous is the safe reading).
      this.identity = null;
      this.upgrading = false;
    });
    secure.on('error', (err) => {
      this.log('warn', 'ldap starttls failed: handshake error', { err: err.message });
      this.destroy();
    });
    this.stream = secure;
    this.attach(secure);
    plain.resume();
  }

  private rootDse(): DirectoryEntry {
    return {
      dn: '',
      attributes: {
        objectClass: ['top'],
        supportedLDAPVersion: ['3'],
        namingContexts: this.identity === null ? [] : this.options.backend.namingContexts(this.identity),
        supportedControl: SUPPORTED_CONTROLS,
        supportedExtension: this.secureContext ? SUPPORTED_EXTENSIONS : [OID_WHO_AM_I],
        vendorName: ['Syntra'],
      },
    };
  }

  private async search(id: number, req: SearchRequest, controls: Control[]): Promise<void> {
    const done = (r: ResultInput, out: Control[] = []) => this.reply(id, Op.searchResultDone, r, out);

    let base: Rdn[];
    try {
      base = normalizeRdns(parseDn(req.baseDn));
    } catch (err) {
      if (err instanceof DnError) return done({ code: ResultCode.invalidDNSyntax, message: 'Invalid base DN.' });
      throw err;
    }

    // The root DSE: readable without a bind, and naming nothing until one.
    if (base.length === 0 && req.scope === Scope.base) {
      const entry = this.rootDse();
      if (matchesFilter(req.filter, prepareEntry(entry))) {
        await this.send(encodeEntry(id, selectAttributes(entry, req.attributes, req.typesOnly)));
      }
      return done({ code: ResultCode.success });
    }

    if (this.identity === null) {
      return done({ code: ResultCode.insufficientAccessRights, message: 'Bind before searching.' });
    }

    if (this.options.backend.stillBound) {
      let bound: boolean;
      try {
        bound = await withTimeout(this.options.backend.stillBound(this.info, this.identity), this.options.operationTimeoutMs);
      } catch (err) {
        if (err instanceof OperationTimeout) return done({ code: ResultCode.timeLimitExceeded });
        this.log('error', 'ldap search failed: unexpected error', { err: (err as Error).message });
        return done({ code: ResultCode.unavailable, message: 'Search could not be completed.' });
      }
      if (!bound) {
        this.identity = null;
        await done({ code: ResultCode.insufficientAccessRights, message: 'Bind no longer valid.' });
        this.disconnect(ResultCode.insufficientAccessRights, 'Bind no longer valid.');
        return;
      }
    }

    const pagedControl = controls.find((c) => c.type === OID_PAGED_RESULTS);
    let page: { size: number; cookie: Buffer } | null = null;
    if (pagedControl) {
      try {
        page = decodePagedResults(pagedControl.value);
      } catch (err) {
        if (err instanceof BerError) return done({ code: ResultCode.protocolError, message: 'Invalid paged results control.' });
        throw err;
      }
    }

    const deadlineMs = Math.min(
      this.options.operationTimeoutMs,
      req.timeLimit > 0 ? req.timeLimit * 1000 : Number.POSITIVE_INFINITY,
    );
    const started = Date.now();

    let all: DirectoryEntry[];
    try {
      all = await withTimeout(this.options.backend.entries(this.info, this.identity), deadlineMs);
    } catch (err) {
      if (err instanceof OperationTimeout) return done({ code: ResultCode.timeLimitExceeded });
      this.log('error', 'ldap search failed: unexpected error', { err: (err as Error).message });
      return done({ code: ResultCode.unavailable, message: 'Search could not be completed.' });
    }

    // Scope, by RDN depth below the base. The base itself must exist.
    let baseFound = false;
    const inScope: DirectoryEntry[] = [];
    for (const entry of all) {
      let depth: number;
      try {
        depth = depthBelow(normalizeRdns(parseDn(entry.dn)), base);
      } catch {
        continue;
      }
      if (depth === 0) baseFound = true;
      if (depth < 0) continue;
      if (req.scope === Scope.base && depth !== 0) continue;
      if (req.scope === Scope.one && depth !== 1) continue;
      inScope.push(entry);
    }
    if (!baseFound) return done({ code: ResultCode.noSuchObject, message: 'No such entry.' });

    const matched = inScope.filter((e) => matchesFilter(req.filter, prepareEntry(e)));

    // Which slice of `matched` this response carries.
    let offset = 0;
    let count = matched.length;
    let sizeExceeded = false;
    const responseControls: Control[] = [];
    const limit = req.sizeLimit > 0 ? req.sizeLimit : Number.POSITIVE_INFINITY;

    if (page) {
      const key = JSON.stringify([req.baseDn, req.scope, req.filter, req.attributes, req.typesOnly]);
      if (page.cookie.length > 0) {
        const state = this.paged.get(page.cookie.toString('hex'));
        this.paged.delete(page.cookie.toString('hex'));
        if (!state || state.key !== key) {
          return done({ code: ResultCode.unwillingToPerform, message: 'Unknown paging cookie.' });
        }
        offset = state.offset;
      }
      // Page size 0 abandons the paged search.
      if (page.size === 0) {
        return done({ code: ResultCode.success }, [{ type: OID_PAGED_RESULTS, critical: false, value: encodePagedResultsValue(0, Buffer.alloc(0)) }]);
      }
      count = Math.min(page.size, matched.length - offset);
      if (offset + count > limit) {
        count = Math.max(0, limit - offset);
        sizeExceeded = true;
      }
      const next = offset + count;
      let cookie = Buffer.alloc(0);
      if (!sizeExceeded && next < matched.length) {
        if (this.paged.size >= MAX_PAGED_SEARCHES) this.paged.delete(this.paged.keys().next().value!);
        cookie = randomBytes(16);
        this.paged.set(cookie.toString('hex'), { key, offset: next });
      }
      responseControls.push({ type: OID_PAGED_RESULTS, critical: false, value: encodePagedResultsValue(matched.length, cookie) });
    } else {
      const ceiling = Math.min(limit, this.options.maxSearchEntries);
      if (matched.length > ceiling) {
        count = ceiling;
        sizeExceeded = true;
      }
    }

    for (const entry of matched.slice(offset, offset + count)) {
      if (this.closed || this.abandoned.has(id)) return;
      if (Date.now() - started > deadlineMs) return done({ code: ResultCode.timeLimitExceeded });
      await this.send(encodeEntry(id, selectAttributes(entry, req.attributes, req.typesOnly)));
    }
    if (this.abandoned.has(id)) return;
    return done(
      sizeExceeded ? { code: ResultCode.sizeLimitExceeded } : { code: ResultCode.success },
      responseControls,
    );
  }
}

function responseTagFor(message: LdapMessage): number {
  switch (message.request.op) {
    case 'bind':
      return Op.bindResponse;
    case 'search':
      return Op.searchResultDone;
    case 'refused':
      return message.request.responseTag;
    default:
      return Op.extendedResponse;
  }
}
