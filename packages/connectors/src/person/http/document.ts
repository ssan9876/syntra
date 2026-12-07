import { z } from 'zod';
import {
  httpAuth,
  httpBaseUrl,
  httpFailureMap,
  httpJsonPath,
  httpListSpec,
} from '../../http/document.js';

/**
 * A person source document: how to read people and their contracts from one
 * JSON HTTP API, written as JSON.
 *
 * The reading half of a target's connector document, and built from the same
 * parts: `auth`, `failures` and the list request with its paging are the
 * target document's own schemas, and the requests go through the same client.
 * There is nothing here that writes, because a person source is read and never
 * written to.
 *
 * One item in the list is one person with one contract, as one row of a
 * delimited file is. `columns` names the values worth reading from an item;
 * those names are what the source's field mappings choose from, so everything
 * after the read is the pipeline the SFTP source feeds.
 */

const trimmed = z.string().trim().min(1);

/** What a mapping calls a value. Shown in the console's column list. */
const columnName = z.string().trim().min(1).max(100);

/**
 * Where a column's value is in an item, and how to read it.
 *
 * `date` keeps the first ten characters of a value that starts with a
 * `YYYY-MM-DD` date, so `2024-03-01T00:00:00+01:00` reads as `2024-03-01`:
 * the date as the HR system wrote it, never converted between time zones.
 */
const column = z.union([
  httpJsonPath,
  z.object({ at: httpJsonPath, as: z.enum(['text', 'date']).default('text') }).strict(),
]);

const peopleResource = z
  .object({
    /**
     * The request that lists every person. `POST` is for an API that reads a
     * report with its field list in the body (BambooHR); the body is sent as
     * JSON and is the same on every page.
     */
    list: httpListSpec
      .extend({
        method: z.enum(['GET', 'POST']).default('GET'),
        body: z.unknown().optional(),
      })
      // A target document's `{{anchor}}`, `{{attr.*}}` and `{{lookup.*}}` have
      // nothing to fill them here: a query parameter would be left out of
      // every request, silently, and a path or body would send the braces.
      .refine((list) => !JSON.stringify(list).includes('{{'), {
        message: 'A person source list takes no {{placeholders}}',
      }),
    /** Column name → where its value is in one item. */
    columns: z
      .record(columnName, column)
      .refine((value) => Object.keys(value).length > 0, { message: 'Name at least one column' })
      .refine((value) => Object.keys(value).length <= 200, { message: 'At most 200 columns' }),
    /**
     * Values that mean "no value", read as empty. BambooHR writes an unset
     * date as `0000-00-00`.
     */
    emptyValues: z.array(z.string().min(1).max(100)).max(20).default([]),
  })
  .strict();

export const personSourceDocument = z
  .object({
    /** Shown in the console. */
    name: trimmed,
    /** The document format's version, checked for the reason a target document's is. */
    version: z.literal(1),
    /** What an administrator should know before using it. Shown in the console. */
    notes: z.string().max(4000).optional(),
    baseUrl: httpBaseUrl,
    /** The credential comes from the vault and is never part of the document. */
    auth: httpAuth,
    /** Sent on every request. The credential never goes here. */
    headers: z.record(z.string(), z.string()).default({}),
    timeoutMs: z.number().int().positive().max(600_000).default(60_000),
    /** Mirrors `GuardedFetchOptions.allowPrivateAddresses`. */
    allowPrivateAddresses: z.boolean().default(false),
    failures: httpFailureMap,
    people: peopleResource,
  })
  .strict();

export type PersonSourceDocument = z.input<typeof personSourceDocument>;
export type ResolvedPersonSourceDocument = z.output<typeof personSourceDocument>;

/**
 * The stored configuration of one `httpJson` person source.
 *
 * The document is embedded, not referenced by name, for the reason a target's
 * is: a shipped document is a starting point an administrator edits.
 */
export const httpJsonSourceConfigSchema = z
  .object({
    document: personSourceDocument,
    /** A ceiling that throws when passed. Never a truncated read. */
    maxRecords: z.number().int().positive().default(200_000),
  })
  .strict();

export type HttpJsonSourceConfig = z.output<typeof httpJsonSourceConfigSchema>;

/** Read from the vault, never stored in `config`. */
export interface HttpJsonSourceCredential {
  credential: string;
}
