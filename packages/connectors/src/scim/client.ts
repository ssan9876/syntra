import { guardedFetch } from '../net/guarded-fetch.js';
import { isTransportError, retryingGet } from '../net/retry.js';
import type { ResolvedScim2TargetConfig } from './config.js';

export interface ScimResponse {
  status: number;
  json: unknown;
  /** Carried for `Retry-After` on a 429 or 503. */
  headers: Headers;
}

/**
 * Thrown by `scimRequest` when the body was not JSON — an HTML error page
 * from a proxy or load balancer in front of the real endpoint is the usual
 * source, and it arrives with a 2xx as often as with an error status.
 *
 * Carries `status` so a caller can classify it exactly the way it classifies
 * any other SCIM failure: `connector.ts`'s `classifyFailure(status)` is the
 * same function a 4xx/5xx JSON error response goes through, matching the
 * split the AD connector makes in `classifyLdapError` between "what
 * happened" and "what to do about it".
 */
export class ScimMalformedBodyError extends Error {
  readonly status: number;

  // The body itself is not in the message: it can quote back the request,
  // and a create carries the initial password.
  constructor(status: number) {
    super(`Response was not JSON (HTTP ${status})`);
    this.name = 'ScimMalformedBodyError';
    this.status = status;
  }
}

/**
 * One authenticated SCIM request. Wire format only — no knowledge here of
 * what a User or a Group means to Provision, matching the split
 * `ldap/connection.ts` makes between "talk to the wire protocol" and
 * "connector.ts decides what to do with it".
 */
export async function scimRequest(
  config: ResolvedScim2TargetConfig & { bearerToken: string },
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  body?: unknown,
): Promise<ScimResponse> {
  const fetcher = guardedFetch({
    allowPrivateAddresses: config.allowPrivateAddresses,
    timeoutMs: config.timeoutMs,
  });
  const url = `${config.baseUrl.replace(/\/$/, '')}${path}`;
  const response = await fetcher(url, {
    method,
    headers: {
      authorization: `Bearer ${config.bearerToken}`,
      accept: 'application/scim+json',
      ...(body === undefined ? {} : { 'content-type': 'application/scim+json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const { status, headers } = response;
  if (text === '') return { status, headers, json: null };
  try {
    return { status, headers, json: JSON.parse(text) };
  } catch {
    throw new ScimMalformedBodyError(status);
  }
}

/**
 * A GET, asked again on a 429, a 5xx, a non-JSON 5xx page from a proxy, a
 * timeout or a reset.
 */
export function scimGet(
  config: ResolvedScim2TargetConfig & { bearerToken: string },
  path: string,
): Promise<ScimResponse> {
  return retryingGet(() => scimRequest(config, 'GET', path), {
    retryableError: (cause) =>
      isTransportError(cause) ||
      (cause instanceof ScimMalformedBodyError && (cause.status === 429 || cause.status >= 500)),
  });
}

/** A list or read that the server answered with an error status. */
export class ScimStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ScimStatusError';
  }
}

/**
 * A value inside a double-quoted SCIM filter string (RFC 7644 3.4.2.2, which
 * takes JSON string rules): a quote or a backslash in the value would
 * otherwise end the string or change the filter.
 */
export function scimFilterString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Thrown when a list answer is not an RFC 7644 ListResponse. */
export class ScimListResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScimListResponseError';
  }
}

/**
 * A guard against a server whose `totalResults` keeps growing with every
 * page. Reaching it is an error, never a quiet stop: a partial list read as
 * complete proposes changes for everybody it left out.
 */
const MAX_PAGES = 10_000;

/** A path without its query, which can hold a filter naming a person. */
function pathOnly(path: string): string {
  return path.split('?')[0] ?? path;
}

/** One page of a ListResponse, checked. `Resources` may be left out at zero. */
function listPage(json: unknown, path: string): { resources: unknown[]; totalResults: number } {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new ScimListResponseError(`${pathOnly(path)} did not answer with a SCIM list response`);
  }
  const body = json as { Resources?: unknown; totalResults?: unknown };
  const totalResults = body.totalResults;
  if (typeof totalResults !== 'number' || !Number.isInteger(totalResults) || totalResults < 0) {
    throw new ScimListResponseError(`${pathOnly(path)} answered with no totalResults`);
  }
  if (body.Resources === undefined || body.Resources === null) return { resources: [], totalResults };
  if (!Array.isArray(body.Resources)) {
    throw new ScimListResponseError(`${pathOnly(path)} answered with Resources that is not a list`);
  }
  return { resources: body.Resources as unknown[], totalResults };
}

/**
 * Every resource of a SCIM collection, page by page (RFC 7644 3.4.2.4).
 *
 * Stops when `startIndex` passes `totalResults` or a page comes back empty,
 * and advances by the number of resources the server returned. A server may
 * return fewer than `count` on any page, so a short page is not the end.
 * Throws rather than returning part of the list.
 */
export async function* scimPaginate(
  config: ResolvedScim2TargetConfig & { bearerToken: string },
  path: string,
  what: string,
): AsyncIterable<unknown> {
  const separator = path.includes('?') ? '&' : '?';
  let startIndex = 1;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_PAGES) {
      throw new ScimListResponseError(`${pathOnly(path)} was still paging after ${MAX_PAGES} pages while ${what}`);
    }
    const result = await scimGet(config, `${path}${separator}startIndex=${startIndex}&count=${config.pageSize}`);
    if (result.status >= 400) {
      throw new ScimStatusError(result.status, `${pathOnly(path)} answered HTTP ${result.status} while ${what}`);
    }
    const { resources, totalResults } = listPage(result.json, path);
    yield* resources;
    if (resources.length === 0) return;
    startIndex += resources.length;
    if (startIndex > totalResults) return;
  }
}
