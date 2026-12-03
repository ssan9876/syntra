import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { ServiceCertificationOptions } from './certification.js';
import { firstIssue } from './protocol.js';

/**
 * A certification scenario as JSON, for `syntra-connector-certify`.
 *
 * The same scenario `certifyConnectorService` takes, with the functions of an
 * anchor replaced by their fixed parts. Every `actionId` is optional and
 * defaults to one unique to the run, so running the file twice against the
 * same system does not answer the second run's create as a retry of the
 * first's.
 */
const attributes = z.record(z.string(), z.array(z.string()));
const actionId = z.string().min(1).optional();

export const scenarioFileSchema = z
  .object({
    name: z.string().min(1).optional(),
    create: z
      .object({
        actionId,
        correlationKey: z.string().min(1),
        attributes,
        enabled: z.boolean().default(true),
        initialPassword: z.string().min(1),
        requirePasswordChange: z.boolean().optional(),
      })
      .strict(),
    update: z.object({ actionId, attributes }).strict().optional(),
    disable: z.object({ actionId, reason: z.string().default('certification') }).strict().optional(),
    entitlement: z
      .object({ id: z.string().min(1), grantActionId: actionId, revokeActionId: actionId })
      .strict()
      .optional(),
    renameTo: z.string().min(1).optional(),
    missingAnchor: z.string().min(1).default('syntra-certification-no-such-account'),
    timeoutMs: z.number().int().positive().optional(),
    pageSize: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

export type ScenarioFile = z.input<typeof scenarioFileSchema>;

/** Reads a parsed scenario file into options for `certifyConnectorService`. */
export function serviceOptionsFromScenario(
  file: unknown,
  connection: { baseUrl: string; secret: string; runId?: string },
): ServiceCertificationOptions {
  const parsed = scenarioFileSchema.safeParse(file);
  if (!parsed.success) throw new Error(`invalid: ${firstIssue(parsed.error)}`);
  const scenario = parsed.data;
  const run = connection.runId ?? randomBytes(4).toString('hex');
  const id = (given: string | undefined, what: string) => given ?? `certify-${run}-${what}`;
  const { update, disable, entitlement } = scenario;

  return {
    baseUrl: connection.baseUrl,
    secret: connection.secret,
    create: {
      op: 'create_account',
      actionId: id(scenario.create.actionId, 'create'),
      correlationKey: scenario.create.correlationKey,
      attributes: scenario.create.attributes,
      enabled: scenario.create.enabled,
      initialPassword: scenario.create.initialPassword,
      ...(scenario.create.requirePasswordChange === undefined
        ? {}
        : { requirePasswordChange: scenario.create.requirePasswordChange }),
    },
    missingAnchor: scenario.missingAnchor,
    ...(scenario.name === undefined ? {} : { name: scenario.name }),
    ...(scenario.renameTo === undefined ? {} : { renameTo: scenario.renameTo }),
    ...(scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs }),
    ...(scenario.pageSize === undefined ? {} : { pageSize: scenario.pageSize }),
    ...(update === undefined
      ? {}
      : {
          update: (anchor: string) => ({
            op: 'update_account' as const,
            actionId: id(update.actionId, 'update'),
            anchor,
            attributes: update.attributes,
          }),
        }),
    ...(disable === undefined
      ? {}
      : {
          disable: (anchor: string) => ({
            op: 'disable_account' as const,
            actionId: id(disable.actionId, 'disable'),
            anchor,
            reason: disable.reason,
          }),
        }),
    ...(entitlement === undefined
      ? {}
      : {
          entitlement: {
            id: entitlement.id,
            grant: (anchor: string) => ({
              op: 'grant_entitlement' as const,
              actionId: id(entitlement.grantActionId, 'grant'),
              anchor,
              entitlementId: entitlement.id,
            }),
            revoke: (anchor: string) => ({
              op: 'revoke_entitlement' as const,
              actionId: id(entitlement.revokeActionId, 'revoke'),
              anchor,
              entitlementId: entitlement.id,
            }),
          },
        }),
  };
}
