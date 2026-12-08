import { z } from 'zod';

/**
 * What the routes in `org-units.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();

/** `GET /org-units`. */
export const getOrgUnitsResponse = z.object({
  orgUnits: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    parentId: uuid.nullable(),
    sourceId: z.string().nullable(),
    sourceAnchor: z.string().nullable(),
    status: z.string(),
    statusReason: z.string().nullable(),
  })),
});

/** `GET /org-units/:id/containers`. */
export const getOrgUnitsByIdContainersResponse = z.object({
  containers: z.array(z.object({
    targetSystemId: uuid,
    targetName: z.string(),
    dn: z.string(),
    state: z.string(),
    source: z.string(),
    previousDn: z.string().nullable(),
    mirroring: z.boolean(),
    mirrored: z.boolean(),
    derivedDn: z.string().nullable(),
    problem: z.string().nullable(),
  })),
});

/** `POST /org-units/:id/containers/:targetSystemId/switch-to-mirrored`. */
export const postOrgUnitsByIdContainersByTargetSystemIdSwitchToMirroredResponse = z.object({
  targetSystemId: uuid,
  dn: z.string(),
  pendingMoveFrom: z.string().nullable(),
});

/** `POST /org-units/:id/containers`. */
export const postOrgUnitsByIdContainersResponse = z.object({
  targetSystemId: z.string(),
  dn: z.string(),
  state: z.enum(['desired', 'adopted']),
});

/** `POST /org-units/:id/deactivate`. */
export const postOrgUnitsByIdDeactivateResponse = z.object({
  name: z.string(),
  tenantId: z.string(),
  id: z.string(),
  status: z.string(),
  sourceId: z.string().nullable(),
  statusReason: z.string().nullable(),
  parentId: z.string().nullable(),
  sourceAnchor: z.string().nullable(),
});

/** `POST /org-units/:id/reactivate`. */
export const postOrgUnitsByIdReactivateResponse = z.object({
  name: z.string(),
  tenantId: z.string(),
  id: z.string(),
  status: z.string(),
  sourceId: z.string().nullable(),
  statusReason: z.string().nullable(),
  parentId: z.string().nullable(),
  sourceAnchor: z.string().nullable(),
});
