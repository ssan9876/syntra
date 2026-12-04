import { z } from 'zod';
import { isServiceAccountSubject } from '@syntra/connectors';

/**
 * What a saved REST API target needs beyond the connector schema.
 *
 * The schema accepts the shipped Google Workspace document's `{adminEmail}`
 * placeholder, so the template validates and can be edited; a target saved
 * with it would fail every run with `invalid_grant`. Refused on save, as a
 * 400 on `config.document.auth.subject`. A connection test is not refused.
 */
const savableHttpTarget = z.object({
  config: z.object({
    document: z.object({
      auth: z
        .object({ type: z.string(), subject: z.unknown().optional() })
        .superRefine((auth, ctx) => {
          if (auth.type !== 'google_service_account') return;
          if (typeof auth.subject === 'string' && isServiceAccountSubject(auth.subject)) return;
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['subject'],
            message: 'Admin to impersonate must be an email address.',
          });
        }),
    }),
  }),
});

/** Throws a `ZodError` naming the field when a target cannot be saved as configured. */
export function assertSavableTargetConfig(type: string, config: Record<string, unknown>): void {
  if (type === 'httpJson') savableHttpTarget.parse({ config });
}
