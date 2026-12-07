import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { CliError, EXIT } from './errors.js';

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  /** Lower-case names. */
  headers: Record<string, string>;
  body: string;
}

export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

export interface TransportOptions {
  /** PEM text of extra certificate authorities to trust, from `--ca-file`. */
  ca?: string;
  timeoutMs: number;
}

/** The most of a response body the CLI reads. A list page is far smaller. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

/**
 * HTTP over `node:http` and `node:https`.
 *
 * Certificates are always checked. `rejectUnauthorized: true` is passed
 * explicitly, so `NODE_TLS_REJECT_UNAUTHORIZED=0` in the environment does not
 * switch checking off for this client either. A private CA is trusted with
 * `--ca-file`, in addition to the public roots, never instead of checking.
 */
export function createNodeTransport(options: TransportOptions): Transport {
  const ca = options.ca === undefined ? undefined : [...rootCertificates, options.ca];
  return (request) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const url = new URL(request.url);
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = send(
        url,
        {
          method: request.method,
          headers: request.headers,
          ...(url.protocol === 'https:' ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : {}),
          timeout: options.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              req.destroy(new Error(`answer larger than ${MAX_BODY_BYTES / 1024 / 1024} MiB`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(res.headers)) {
              if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
            }
            resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8') });
          });
          res.on('error', (error) => reject(networkError(url, error)));
        },
      );
      req.on('timeout', () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
      req.on('error', (error) => reject(networkError(url, error)));
      if (request.body !== undefined) req.write(request.body);
      req.end();
    });
}

const TLS_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_UNTRUSTED',
]);

/**
 * A failure to talk to the server at all, named by host. Built from the
 * error's code and message only: a request's headers never reach it.
 */
export function networkError(url: URL, error: Error & { code?: string }): CliError {
  const code = error.code ?? '';
  if (TLS_CODES.has(code)) {
    return new CliError(
      `TLS certificate of ${url.host} was not accepted: ${error.message}. Pass --ca-file with the issuing CA's certificate.`,
      EXIT.unavailable,
    );
  }
  const reason =
    code === 'ECONNREFUSED' ? 'connection refused'
      : code === 'ENOTFOUND' ? 'host not found'
        : code === 'ETIMEDOUT' ? 'timed out'
          : code === 'ECONNRESET' ? 'connection reset'
            : error.message;
  return new CliError(`Could not reach ${url.host}: ${reason}.`, EXIT.unavailable, code ? `Error code ${code}.` : null);
}
