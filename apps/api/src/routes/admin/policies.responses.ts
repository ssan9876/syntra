import { z } from 'zod';

/**
 * What the routes in `policies.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();

/** `GET /policy`. */
export const getPolicyResponse = z.object({
  rules: z.array(z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
    position: z.number().int(),
    outcome: z.string(),
    factorType: z.string().nullable(),
    applicationIds: z.array(z.string()),
    groupIds: z.array(z.string()),
    contractField: z.string().nullable(),
    contractValues: z.array(z.string()),
    ipRanges: z.array(z.string()),
    devicePlatforms: z.array(z.string()),
    countries: z.array(z.string()),
    daysOfWeek: z.array(z.number().int()),
    startMinute: z.number().int().nullable(),
    endMinute: z.number().int().nullable(),
    timezone: z.string().nullable(),
  })),
  routes: z.array(z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
    position: z.number().int(),
    upstreamIdpId: uuid.nullable(),
    applicationIds: z.array(z.string()),
    loginDomains: z.array(z.string()),
    ipRanges: z.array(z.string()),
    daysOfWeek: z.array(z.number().int()),
    startMinute: z.number().int().nullable(),
    endMinute: z.number().int().nullable(),
    timezone: z.string().nullable(),
  })),
  negotiate: z.array(z.unknown()),
  fallback: z.object({
    outcome: z.string(),
    factorType: z.string().nullable(),
  }),
});

/** `PUT /policy/default`. */
export const putPolicyDefaultResponse = z.object({
  rules: z.array(z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
    position: z.number().int(),
    outcome: z.string(),
    factorType: z.string().nullable(),
    applicationIds: z.array(z.string()),
    groupIds: z.array(z.string()),
    contractField: z.string().nullable(),
    contractValues: z.array(z.string()),
    ipRanges: z.array(z.string()),
    devicePlatforms: z.array(z.string()),
    countries: z.array(z.string()),
    daysOfWeek: z.array(z.number().int()),
    startMinute: z.number().int().nullable(),
    endMinute: z.number().int().nullable(),
    timezone: z.string().nullable(),
  })),
  routes: z.array(z.unknown()),
  negotiate: z.array(z.unknown()),
  fallback: z.object({
    outcome: z.string(),
    factorType: z.string().nullable(),
  }),
});

/** `POST /policy/rules`. */
export const postPolicyRulesResponse = z.object({
  id: uuid,
  name: z.string(),
  enabled: z.boolean(),
  position: z.number().int(),
  outcome: z.string(),
  factorType: z.string().nullable(),
  applicationIds: z.array(z.string()),
  groupIds: z.array(z.string()),
  contractField: z.string().nullable(),
  contractValues: z.array(z.string()),
  ipRanges: z.array(z.string()),
  devicePlatforms: z.array(z.string()),
  countries: z.array(z.string()),
  daysOfWeek: z.array(z.number().int()),
  startMinute: z.number().int().nullable(),
  endMinute: z.number().int().nullable(),
  timezone: z.string().nullable(),
});

/** `PUT /policy/rules/order`. */
export const putPolicyRulesOrderResponse = z.object({
  rules: z.array(z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
    position: z.number().int(),
    outcome: z.string(),
    factorType: z.string().nullable(),
    applicationIds: z.array(z.string()),
    groupIds: z.array(z.string()),
    contractField: z.string().nullable(),
    contractValues: z.array(z.string()),
    ipRanges: z.array(z.string()),
    devicePlatforms: z.array(z.string()),
    countries: z.array(z.string()),
    daysOfWeek: z.array(z.number().int()),
    startMinute: z.number().int().nullable(),
    endMinute: z.number().int().nullable(),
    timezone: z.string().nullable(),
  })),
  routes: z.array(z.unknown()),
  negotiate: z.array(z.unknown()),
  fallback: z.object({
    outcome: z.string(),
    factorType: z.unknown().nullable(),
  }),
});

/** `PUT /policy/rules/:ruleId`. */
export const putPolicyRulesByRuleIdResponse = z.object({
  id: uuid,
  name: z.string(),
  enabled: z.boolean(),
  position: z.number().int(),
  outcome: z.string(),
  factorType: z.string().nullable(),
  applicationIds: z.array(z.string()),
  groupIds: z.array(z.string()),
  contractField: z.string().nullable(),
  contractValues: z.array(z.string()),
  ipRanges: z.array(z.string()),
  devicePlatforms: z.array(z.string()),
  countries: z.array(z.string()),
  daysOfWeek: z.array(z.number().int()),
  startMinute: z.number().int().nullable(),
  endMinute: z.number().int().nullable(),
  timezone: z.string().nullable(),
});
