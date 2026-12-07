import type { z } from 'zod';
import type { SourceConnector } from './types.js';
import { traceConnector } from '../observability/tracing.js';
import { sftpDelimitedConnector } from './sftp/connector.js';
import { sftpDelimitedConfigSchema } from './sftp/config.js';
import { httpJsonSourceConnector } from './http/connector.js';
import { httpJsonSourceConfigSchema } from './http/document.js';

/**
 * Every `PersonSource.type` this package can read.
 *
 * A plain lookup, for the reason `registry.ts` gives for target connectors: a
 * second family needs no migration of the database column, and adding one is
 * one more entry in each of the two records below rather than a new mechanism.
 */
export const PERSON_SOURCE_TYPES = ['sftpDelimited', 'httpJson'] as const;
export type PersonSourceType = (typeof PERSON_SOURCE_TYPES)[number];

export class UnknownPersonSourceTypeError extends Error {
  constructor(readonly type: string) {
    super(
      `Unknown person source type "${type}". Known types: ` +
        PERSON_SOURCE_TYPES.join(', '),
    );
    this.name = 'UnknownPersonSourceTypeError';
  }
}

/**
 * Type-erased to `never` for the reason the target registry records: each
 * connector's real `Config` differs, and this map exists precisely so a caller
 * can select one by `PersonSource.type` at runtime, when no static type can
 * name which one it will get.
 */
const CONNECTORS: Record<PersonSourceType, SourceConnector<never>> = {
  sftpDelimited: sftpDelimitedConnector as unknown as SourceConnector<never>,
  httpJson: httpJsonSourceConnector as unknown as SourceConnector<never>,
};

const CONFIG_SCHEMAS: Record<PersonSourceType, z.ZodTypeAny> = {
  sftpDelimited: sftpDelimitedConfigSchema,
  httpJson: httpJsonSourceConfigSchema,
};

function isKnownType(type: string): type is PersonSourceType {
  return (PERSON_SOURCE_TYPES as readonly string[]).includes(type);
}

export function personSourceConnectorFor(type: string): SourceConnector<never> {
  if (!isKnownType(type)) throw new UnknownPersonSourceTypeError(type);
  // Spanned per operation when tracing is on; the connector itself when off.
  return traceConnector(type, CONNECTORS[type]);
}

export function personSourceConfigSchemaFor(type: string): z.ZodTypeAny {
  if (!isKnownType(type)) throw new UnknownPersonSourceTypeError(type);
  return CONFIG_SCHEMAS[type];
}

/**
 * The vault credential, as the fields the connector for `type` reads it from.
 *
 * A source has one vault entry. For SFTP it is a private key (multi-line, with
 * a PEM banner) or else a password. For `httpJson` it is whatever the
 * document's `auth` says, passed whole: a Google service account key is JSON
 * with a PEM key inside it, and must not be mistaken for an SFTP key.
 */
export function personSourceCredentialFields(type: string, credential: string): Record<string, string> {
  if (!isKnownType(type)) throw new UnknownPersonSourceTypeError(type);
  if (type === 'httpJson') return { credential };
  const isKey = credential.includes('BEGIN') && credential.includes('PRIVATE KEY');
  return isKey ? { privateKey: credential } : { password: credential };
}
