import { guardedFetch } from '../net/guarded-fetch.js';
import type { ResolvedScim2TargetConfig } from './config.js';

export interface ScimResponse {
  status: number;
  json: unknown;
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

  constructor(status: number, rawBody: string) {
    super(
      `Response was not JSON (HTTP ${status}): ${rawBody.slice(0, 200)}`,
    );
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
  if (text === '') return { status: response.status, json: null };
  try {
    return { status: response.status, json: JSON.parse(text) };
  } catch {
    throw new ScimMalformedBodyError(response.status, text);
  }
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

/** One page of a ListResponse, checked. `Resources` may be left out at zero. */
function listPage(json: unknown, path: string): { resources: unknown[]; totalResults: number } {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new ScimListResponseError(`${path} did not answer with a SCIM list response`);
  }
  const body = json as { Resources?: unknown; totalResults?: unknown };
  const totalResults = body.totalResults;
  if (typeof totalResults !== 'number' || !Number.isInteger(totalResults) || totalResults < 0) {
    throw new ScimListResponseError(`${path} answered with no totalResults`);
  }
  if (body.Resources === undefined || body.Resources === null) return { resources: [], totalResults };
  if (!Array.isArray(body.Resources)) {
    throw new ScimListResponseError(`${path} answered with Resources that is not a list`);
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
      throw new ScimListResponseError(`${path} was still paging after ${MAX_PAGES} pages while ${what}`);
    }
    const result = await scimRequest(
      config,
      'GET',
      `${path}${separator}startIndex=${startIndex}&count=${config.pageSize}`,
    );
    if (result.status >= 400) {
      throw new Error(`${path} answered HTTP ${result.status} while ${what}`);
    }
    const { resources, totalResults } = listPage(result.json, path);
    yield* resources;
    if (resources.length === 0) return;
    startIndex += resources.length;
    if (startIndex > totalResults) return;
  }
}
