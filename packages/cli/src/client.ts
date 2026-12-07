import { ApiError, CliError, EXIT, UsageError, type Problem } from './errors.js';
import {
  OPERATIONS,
  OPERATION_INDEX,
  type OperationId,
  type OperationIndexEntry,
  type Operations,
} from './generated/api.js';
import type { HttpResponse, Transport } from './transport.js';

export const CLI_VERSION = '0.1.0';
export const CHANGE_REASON_HEADER = 'X-Syntra-Change-Reason';

export interface ClientOptions {
  baseUrl: string;
  token: string;
  transport: Transport;
  /** Where `--verbose` lines go. Null when not verbose. */
  trace: ((line: string) => void) | null;
  now(): Date;
}

/** The 202 a write held by Change control answers with. */
export interface HeldChange {
  status: 'pending_approval';
  changeRequestId: string;
  links: { self: string };
}

export type ChangeRequest = Operations['getChangeRequestsById']['response'];

export interface RawResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined> | undefined;
  body?: unknown;
  /** `X-Syntra-Change-Reason`, for a write Change control may hold. */
  reason?: string | undefined;
}

type CallArgs<K extends OperationId> = {
  path?: Operations[K]['pathParams'];
  query?: Operations[K]['query'];
  body?: Operations[K]['body'];
  reason?: string;
};

/** The paging envelope every paginated list answers with. */
export interface Page {
  total: number;
  page: number;
  pageSize: number;
}

/** The largest page the API serves (`pageSize` at most 200). */
export const MAX_PAGE_SIZE = 200;

/**
 * The administration API, over a token.
 *
 * The token goes in the `Authorization` header and nowhere else: not in a URL,
 * not in a trace line, not in an error. `--verbose` prints the method, the
 * URL, the status, the time taken and the server's request id.
 */
export class ApiClient {
  constructor(private readonly options: ClientOptions) {}

  get baseUrl(): string {
    return this.options.baseUrl;
  }

  /**
   * Refuses, without sending it, a call the contract says no token may make.
   * The server would answer `403 token-not-accepted`; saying so here names
   * the operation and costs nothing.
   */
  static sessionOnly(method: string, path: string): OperationIndexEntry | null {
    const entry = findOperation(method, path);
    return entry && !entry.tokenAllowed ? entry : null;
  }

  async request(method: string, path: string, options: RequestOptions = {}): Promise<RawResult> {
    const refused = ApiClient.sessionOnly(method, path);
    if (refused) throw sessionOnlyError(refused);

    const url = new URL(this.options.baseUrl + path);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers: Record<string, string> = {
      accept: 'application/json, application/problem+json',
      authorization: `Bearer ${this.options.token}`,
      'user-agent': `syntra-cli/${CLI_VERSION} node/${process.versions.node}`,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['content-type'] = 'application/json';
    }
    if (options.reason !== undefined) {
      // URI-encoded, as the console sends it, so any text survives a header.
      headers[CHANGE_REASON_HEADER.toLowerCase()] = encodeURIComponent(options.reason);
    }

    const started = this.options.now().getTime();
    this.trace(`> ${method} ${url.toString()}`);
    let response: HttpResponse;
    try {
      response = await this.options.transport({ method, url: url.toString(), headers, ...(body === undefined ? {} : { body }) });
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError(`Could not reach ${url.host}: ${(error as Error).message}.`, EXIT.unavailable);
    }
    const parsed = parseBody(response);
    const requestId = requestIdOf(response, parsed);
    this.trace(
      `< ${response.status} in ${this.options.now().getTime() - started} ms${requestId ? `, request id ${requestId}` : ''}`,
    );
    if (response.headers.deprecation) {
      this.trace(`! ${method} ${url.pathname} is deprecated; sunset ${response.headers.sunset ?? 'not announced'}.`);
    }

    if (response.status >= 400) {
      const problem = asProblem(parsed, response.status);
      const error = new ApiError(problem, method, url.pathname, requestId);
      if (error.kind === 'token-not-accepted') {
        throw new CliError(
          `Session only: ${method} ${url.pathname} refuses API tokens. Use the console.`,
          EXIT.refused,
          error.verboseDetail,
        );
      }
      throw error;
    }
    return { status: response.status, headers: response.headers, body: parsed };
  }

  /** A typed call of one operation in the contract. */
  async call<K extends OperationId>(operationId: K, args: CallArgs<K> = {}): Promise<Operations[K]['response']> {
    const result = await this.send(operationId, args);
    if (isHeldChange(result)) throw heldError(result.body as HeldChange, false);
    return result.body as Operations[K]['response'];
  }

  /** The same, keeping the status, so a caller can tell a held write (202) apart. */
  async send<K extends OperationId>(operationId: K, args: CallArgs<K> = {}): Promise<RawResult> {
    const { method, path } = OPERATIONS[operationId];
    return this.request(method, fillPath(path, (args.path ?? {}) as Record<string, string>), {
      query: args.query as RequestOptions['query'],
      body: args.body,
      reason: args.reason,
    });
  }

  /**
   * Rows of a paginated list, `limit` of them or, with `all`, every one.
   * Stops when `page * pageSize >= total`, as the API's paging contract says.
   */
  async paged<K extends OperationId>(
    operationId: K,
    rowsKey: string,
    query: Operations[K]['query'],
    { limit, all }: { limit: number; all: boolean },
  ): Promise<{ rows: Record<string, unknown>[]; total: number }> {
    const rows: Record<string, unknown>[] = [];
    const pageSize = all ? MAX_PAGE_SIZE : Math.min(Math.max(limit, 1), MAX_PAGE_SIZE);
    for (let page = 1; ; page += 1) {
      const body = (await this.call(operationId, {
        query: { ...(query as object), page, pageSize } as Operations[K]['query'],
      })) as unknown as Record<string, unknown> & Page;
      const pageRows = body[rowsKey];
      if (!Array.isArray(pageRows)) {
        throw new CliError(`The answer of ${OPERATIONS[operationId].path} has no "${rowsKey}" list.`, EXIT.unavailable);
      }
      rows.push(...(pageRows as Record<string, unknown>[]));
      const total = typeof body.total === 'number' ? body.total : rows.length;
      if (!all && rows.length >= limit) return { rows: rows.slice(0, limit), total };
      if (pageRows.length === 0 || page * pageSize >= total) return { rows, total };
    }
  }

  async changeRequest(id: string): Promise<ChangeRequest> {
    return this.call('getChangeRequestsById', { path: { id } });
  }

  private trace(line: string): void {
    this.options.trace?.(line);
  }
}

export function isHeldChange(result: RawResult): boolean {
  const body = result.body as Partial<HeldChange> | null;
  return result.status === 202 && body !== null && typeof body === 'object' && body.status === 'pending_approval';
}

/** A held write, said as what it is and what follows. Exit 4. */
export function heldError(held: HeldChange, waited: boolean): CliError {
  return new CliError(
    waited
      ? `Change request ${held.changeRequestId} is still waiting for approval.`
      : `Held for approval: change request ${held.changeRequestId}. Another administrator approves it under Change control; follow it with syntra change-requests wait ${held.changeRequestId}.`,
    EXIT.waiting,
  );
}

export function sessionOnlyError(entry: OperationIndexEntry): CliError {
  return new CliError(`Session only: ${entry.method} ${entry.path} refuses API tokens. Use the console.`, EXIT.refused);
}

/** The contract's entry for a concrete method and path, such as `POST /api/admin/backups`. */
export function findOperation(method: string, path: string): OperationIndexEntry | null {
  const bare = path.split('?')[0]!.replace(/\/+$/, '');
  const segments = bare.split('/');
  const upper = method.toUpperCase();
  let best: OperationIndexEntry | null = null;
  let bestStatic = -1;
  for (const entry of OPERATION_INDEX) {
    if (entry.method !== upper) continue;
    const template = entry.path.split('/');
    if (template.length !== segments.length) continue;
    let statics = 0;
    let matches = true;
    for (let i = 0; i < template.length; i += 1) {
      const part = template[i]!;
      if (part.startsWith('{')) continue;
      if (part !== segments[i]) {
        matches = false;
        break;
      }
      statics += 1;
    }
    // A static segment beats a parameter: `/sources/test` is not `/sources/{id}`.
    if (matches && statics > bestStatic) {
      best = entry;
      bestStatic = statics;
    }
  }
  return best;
}

export function fillPath(template: string, params: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params[name];
    if (value === undefined) throw new UsageError(`Missing ${name} for ${template}.`);
    return encodeURIComponent(value);
  });
}

function parseBody(response: HttpResponse): unknown {
  if (response.body === '') return null;
  const type = response.headers['content-type'] ?? '';
  if (!type.includes('json')) return response.body;
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    throw new CliError(`The server's answer (${response.status}) is not valid JSON.`, EXIT.unavailable);
  }
}

function requestIdOf(response: HttpResponse, body: unknown): string | null {
  if (body && typeof body === 'object' && typeof (body as { requestId?: unknown }).requestId === 'string') {
    return (body as { requestId: string }).requestId;
  }
  return response.headers['x-request-id'] ?? null;
}

/** The answer as a problem, also when a proxy in front answered with HTML. */
function asProblem(body: unknown, status: number): Problem {
  if (body && typeof body === 'object' && typeof (body as Problem).title === 'string') {
    const problem = body as Problem;
    return { ...problem, type: typeof problem.type === 'string' ? problem.type : 'about:blank', status: problem.status || status };
  }
  const titles: Record<number, string> = {
    401: 'Unauthenticated',
    403: 'Forbidden',
    404: 'Not found',
    429: 'Too many requests',
    502: 'Bad gateway',
    503: 'Service unavailable',
    504: 'Gateway timeout',
  };
  return { type: 'about:blank', title: titles[status] ?? `Request failed (${status})`, status };
}
