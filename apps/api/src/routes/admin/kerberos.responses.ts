import { z } from 'zod';

/**
 * What the routes in `kerberos.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /kerberos`. */
export const getKerberosResponse = z.object({
  enabled: z.boolean(),
  realm: z.string(),
  servicePrincipal: z.string(),
  directorySourceId: uuid.nullable(),
  matchBy: z.enum(['samAccountName', 'userPrincipalName']),
  keys: z.array(z.object({
    principal: z.string(),
    realm: z.string(),
    kvno: z.number().int(),
    etype: z.string(),
    matches: z.boolean(),
  })),
  keytabUploadedAt: timestamp.nullable(),
  skipped: z.array(z.object({
    principal: z.string(),
    realm: z.string(),
    kvno: z.number(),
    etype: z.string(),
  })).optional(),
});

/** `PUT /kerberos`. */
export const putKerberosResponse = z.object({
  enabled: z.boolean(),
  realm: z.string(),
  servicePrincipal: z.string(),
  directorySourceId: uuid.nullable(),
  matchBy: z.enum(['samAccountName', 'userPrincipalName']),
  keys: z.array(z.object({
    principal: z.string(),
    realm: z.string(),
    kvno: z.number().int(),
    etype: z.string(),
    matches: z.boolean(),
  })),
  keytabUploadedAt: timestamp.nullable(),
  skipped: z.array(z.object({
    principal: z.string(),
    realm: z.string(),
    kvno: z.number(),
    etype: z.string(),
  })).optional(),
});

/** `PUT /kerberos/keytab`. */
export const putKerberosKeytabResponse = z.object({
  enabled: z.boolean(),
  realm: z.string(),
  servicePrincipal: z.string(),
  directorySourceId: uuid.nullable(),
  matchBy: z.enum(['samAccountName', 'userPrincipalName']),
  keys: z.array(z.object({
    principal: z.string(),
    realm: z.string(),
    kvno: z.number().int(),
    etype: z.string(),
    matches: z.boolean(),
  })),
  keytabUploadedAt: timestamp.nullable(),
  skipped: z.array(z.object({
    principal: z.string(),
    realm: z.string(),
    kvno: z.number().int(),
    etype: z.string(),
  })).optional(),
});

/** `DELETE /kerberos/keytab`. */
export const deleteKerberosKeytabResponse = z.object({
  enabled: z.boolean(),
  realm: z.string(),
  servicePrincipal: z.string(),
  directorySourceId: uuid.nullable(),
  matchBy: z.enum(['samAccountName', 'userPrincipalName']),
  keys: z.array(z.object({
    principal: z.string(),
    realm: z.string(),
    kvno: z.number(),
    etype: z.string(),
    matches: z.boolean(),
  })),
  keytabUploadedAt: timestamp.nullable(),
  skipped: z.array(z.object({
    principal: z.string(),
    realm: z.string(),
    kvno: z.number(),
    etype: z.string(),
  })).optional(),
});
