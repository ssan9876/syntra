import { z } from 'zod';

/**
 * What the routes in `roles.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();

/** `GET /roles/presets`. */
export const getRolesPresetsResponse = z.object({
  presets: z.array(z.object({
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    permissions: z.array(z.string()),
  })),
});

/** `POST /roles/presets/:key`. */
export const postRolesPresetsByKeyResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  description: z.string().nullable(),
  permissions: z.array(z.string()),
  builtIn: z.boolean(),
  systemKey: z.string().nullable(),
});

/** `GET /roles`. */
export const getRolesResponse = z.object({
  restricted: z.array(z.string()),
  catalog: z.array(z.string()),
  roles: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    description: z.string().nullable(),
    permissions: z.array(z.string()),
    builtIn: z.boolean(),
    systemKey: z.string().nullable(),
    assignmentCount: z.number().int(),
    holders: z.array(z.object({
      userId: uuid,
      login: z.string(),
      displayName: z.string(),
      status: z.string(),
      scopeOrgUnitId: uuid.nullable(),
    })),
  })),
  viewerIsOwner: z.boolean(),
});

/** `POST /roles`. */
export const postRolesResponse = z.object({
  id: uuid,
  tenantId: uuid,
  name: z.string(),
  description: z.string().nullable(),
  permissions: z.array(z.string()),
  builtIn: z.boolean(),
  systemKey: z.string().nullable(),
});
