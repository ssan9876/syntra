import { paginate, readPath } from '../../http/client.js';
import { REDACTED } from '../../observability/redact.js';
import type {
  PersonSnapshotRecord,
  SourceConnectionResult,
  SourceConnector,
} from '../types.js';
import type {
  HttpJsonSourceConfig,
  HttpJsonSourceCredential,
  ResolvedPersonSourceDocument,
} from './document.js';

type Config = HttpJsonSourceConfig & HttpJsonSourceCredential;

/**
 * Thrown, never returned, and never a truncated read: every person past the
 * ceiling would be absent, and absence departs people.
 */
export class RecordCeilingExceededError extends Error {
  constructor(readonly maxRecords: number) {
    super(`Source has more than this source's limit of ${maxRecords} records.`);
    this.name = 'RecordCeilingExceededError';
  }
}

/** How many records `test` reads: enough to show the columns hold values. */
const SAMPLE_RECORDS = 25;

/**
 * The credential, removed from a message before anybody sees it.
 *
 * The shared client already keeps a URL's query out of its errors and redacts
 * the credential from a system's own failure text. This is the second lock:
 * whatever a message is built from later, the credential is matched literally,
 * as sent in a URL, and as HTTP Basic sends it.
 */
export function redactSourceCredential(message: string, config: Config): string {
  const secret = config.credential;
  if (typeof secret !== 'string' || secret.length < 4) return message;
  const auth = config.document.auth;
  // As typed, as `encodeURIComponent` writes it, and as a query string does
  // (`URLSearchParams`, which writes a space as `+`).
  const spellings = new Set([
    secret,
    encodeURIComponent(secret),
    new URLSearchParams({ k: secret }).toString().slice(2),
  ]);
  if (auth.type === 'basic') {
    const pair = auth.credentialAs === 'username' ? `${secret}:x` : `${auth.username ?? ''}:${secret}`;
    spellings.add(Buffer.from(pair).toString('base64'));
  }
  let text = message;
  for (const spelling of spellings) text = text.split(spelling).join(REDACTED);
  return text;
}

/**
 * An error from the shared client, in a source's words and without the
 * credential. The client was written for targets and says "the target".
 */
function sourceError(cause: unknown, config: Config): Error {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  error.message = redactSourceCredential(
    error.message.replace(/\bthe target\b/g, 'the source'),
    config,
  );
  // The stack was written with the original message, and a logger prints it.
  if (typeof error.stack === 'string') error.stack = redactSourceCredential(error.stack, config);
  // A cause from the HTTP layer (undici quotes an invalid header value whole)
  // is never shown, so it is dropped rather than walked.
  if ('cause' in error) delete (error as { cause?: unknown }).cause;
  return error;
}

/** `{companyDomain}` and the like, left in a shipped document. */
function unreplacedPlaceholder(document: ResolvedPersonSourceDocument): string | undefined {
  const auth = document.auth;
  const places = [
    document.baseUrl,
    ...(auth.type === 'oauth2' ? [auth.tokenUrl, auth.clientId] : []),
    ...(auth.type === 'basic' ? [auth.username ?? ''] : []),
  ];
  for (const text of places) {
    const found = /\{[^{}]+\}/.exec(text);
    if (found) return found[0];
  }
  return undefined;
}

function assertReady(document: ResolvedPersonSourceDocument): void {
  const placeholder = unreplacedPlaceholder(document);
  if (placeholder !== undefined) {
    throw new Error(`Source document still contains the placeholder ${placeholder}. Replace it.`);
  }
}

const DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$/;

/**
 * One item as one row: every column a single string, as a delimited cell is.
 *
 * A column whose path holds an object or a list is a read failure for that
 * person, not an empty cell. Reading it as empty would turn a document that
 * points at the wrong place into a file full of people with no department.
 *
 * `externalId` is a placeholder the run reports failures against; the mapped
 * correlation column replaces it, as it does for a delimited row.
 */
function toRecord(
  people: ResolvedPersonSourceDocument['people'],
  item: unknown,
  index: number,
): PersonSnapshotRecord {
  const externalId = `record-${index + 1}`;
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return { externalId, fields: {}, contracts: [], readFailure: 'The record is not a JSON object.' };
  }

  const fields: Record<string, string> = {};
  const unreadable: string[] = [];
  for (const [name, spec] of Object.entries(people.columns)) {
    const at = typeof spec === 'string' ? spec : spec.at;
    const as = typeof spec === 'string' ? 'text' : spec.as;
    const value = readPath(item, at);
    if (value === undefined || value === null) {
      fields[name] = '';
    } else if (typeof value === 'object') {
      unreadable.push(name);
    } else {
      let text = String(value);
      if (as === 'date') text = DATE_PREFIX.exec(text.trim())?.[1] ?? text;
      fields[name] = people.emptyValues.includes(text) ? '' : text;
    }
  }

  if (unreadable.length > 0) {
    return {
      externalId,
      fields,
      contracts: [],
      readFailure: `Column ${unreadable.map((name) => `"${name}"`).join(', ')} is not a single value.`,
    };
  }
  // The contract is built by the mapping layer, from the same row.
  return { externalId, fields, contracts: [] };
}

/**
 * People and contracts read from a JSON HTTP API a document describes.
 *
 * Requests, authentication, paging and retries are `http/client.ts`, which is
 * what a REST target uses: `guardedFetch` for every request, the credential
 * never sent to another origin, and a page that fails mid-walk thrown, never
 * returned short.
 */
export const httpJsonSourceConnector: SourceConnector<Config> = {
  async test(config): Promise<SourceConnectionResult> {
    const { document } = config;
    const columns = Object.keys(document.people.columns);
    try {
      assertReady(document);
      const filled = new Set<string>();
      let sampled = 0;
      for await (const item of paginate(document, config.credential, document.people.list)) {
        const record = toRecord(document.people, item, sampled);
        for (const [name, value] of Object.entries(record.fields)) {
          if (value !== '') filled.add(name);
        }
        sampled += 1;
        if (sampled >= SAMPLE_RECORDS) break;
      }
      if (sampled === 0) {
        return { ok: true, message: 'Connected. The source returned no records.', columns, recordsSampled: 0 };
      }
      const blank = columns.filter((name) => !filled.has(name));
      return {
        ok: true,
        message:
          `Read ${sampled} ${sampled === 1 ? 'record' : 'records'}.` +
          (blank.length > 0 ? ` No value in: ${blank.join(', ')}.` : ''),
        columns,
        recordsSampled: sampled,
      };
    } catch (cause) {
      return { ok: false, message: sourceError(cause, config).message };
    }
  },

  /** Every record or a throw. */
  async *read(config): AsyncIterable<PersonSnapshotRecord> {
    const { document } = config;
    let index = 0;
    try {
      assertReady(document);
      for await (const item of paginate(document, config.credential, document.people.list)) {
        if (index >= config.maxRecords) throw new RecordCeilingExceededError(config.maxRecords);
        yield toRecord(document.people, item, index);
        index += 1;
      }
    } catch (cause) {
      // The run stores this message on its row and shows it in the console.
      throw sourceError(cause, config);
    }
  },
};
