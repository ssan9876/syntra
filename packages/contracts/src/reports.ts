import { z } from 'zod';

/**
 * Built-in reports (run now, download as CSV, deliver on a schedule).
 *
 * Every report is one query with a closed set of parameters. The parameter
 * objects are STRICT: a misspelt filter that zod stripped would run the
 * report over the whole tenant where the caller asked for one system.
 */

export const REPORT_IDS = [
  'access_holders',
  'leavers_with_accounts',
  'orphan_accounts',
  'review_completion',
  'privileged_holders',
  'sign_in_failures',
] as const;
export type ReportId = (typeof REPORT_IDS)[number];

/** A Govern system id: a target system's id, or the literal `syntra`. */
const systemId = z.string().trim().min(1).max(200);
const resourceId = z.string().trim().min(1).max(500);

export const REPORT_PARAMS = {
  access_holders: z.object({ systemId, resourceId: resourceId.optional() }).strict(),
  leavers_with_accounts: z.object({}).strict(),
  orphan_accounts: z.object({ systemId: systemId.optional() }).strict(),
  review_completion: z.object({ campaignId: z.string().uuid().optional() }).strict(),
  privileged_holders: z.object({ systemId: systemId.optional() }).strict(),
  /** A period ending when the report runs, so a schedule always reads the latest days. */
  sign_in_failures: z.object({ days: z.number().int().min(1).max(90).default(7) }).strict(),
} as const satisfies Record<ReportId, z.ZodType>;

export type ReportParams<R extends ReportId = ReportId> = z.infer<(typeof REPORT_PARAMS)[R]>;

export const reportId = z.enum(REPORT_IDS);

/** A report and its parameters, validated against that report's own schema. */
export const reportRequest = z
  .object({
    report: reportId,
    params: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
  .transform((value, ctx) => {
    const parsed = REPORT_PARAMS[value.report].safeParse(value.params);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['params', ...issue.path] } as never);
      }
      return z.NEVER;
    }
    return { report: value.report, params: parsed.data as Record<string, unknown> };
  });

export type ReportRequest = z.output<typeof reportRequest>;

export const REPORT_CADENCES = ['daily', 'weekly', 'monthly'] as const;
export type ReportCadence = (typeof REPORT_CADENCES)[number];

/** Recipients per schedule. */
export const REPORT_SCHEDULE_MAX_RECIPIENTS = 20;

const scheduleShape = {
  name: z.string().trim().min(1).max(100),
  report: reportId,
  params: z.record(z.string(), z.unknown()).default({}),
  cadence: z.enum(REPORT_CADENCES),
  /** `HH:MM`, 24-hour, in the tenant's time zone. */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24-hour'),
  /** 1 (Monday) to 7 (Sunday). Required for a weekly schedule. */
  weekday: z.number().int().min(1).max(7).nullable().default(null),
  /** 1 to 28. Required for a monthly schedule. */
  monthDay: z.number().int().min(1).max(28).nullable().default(null),
  enabled: z.boolean().default(true),
  recipientUserIds: z
    .array(z.string().uuid())
    .min(1)
    .max(REPORT_SCHEDULE_MAX_RECIPIENTS)
    .refine((ids) => new Set(ids).size === ids.length, 'each account once'),
};

export const reportScheduleBody = z
  .object(scheduleShape)
  .strict()
  .superRefine((value, ctx) => {
    if (value.cadence === 'weekly' && value.weekday === null) {
      ctx.addIssue({ code: 'custom', message: 'a weekly schedule needs a weekday', path: ['weekday'] });
    }
    if (value.cadence === 'monthly' && value.monthDay === null) {
      ctx.addIssue({ code: 'custom', message: 'a monthly schedule needs a day of the month', path: ['monthDay'] });
    }
    const parsed = REPORT_PARAMS[value.report].safeParse(value.params);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['params', ...issue.path] } as never);
      }
    }
  });

export type ReportScheduleBody = z.infer<typeof reportScheduleBody>;

export const reportOptionsQuery = z.object({
  kind: z.enum(['systems', 'resources', 'campaigns', 'accounts']),
  systemId: systemId.optional(),
  /** For `accounts`: a login or name to look for. */
  q: z.string().trim().max(100).optional(),
});

export const reportSettingsBody = z
  .object({
    /** An IANA zone name, e.g. `Europe/Amsterdam`. Checked by the server. */
    timeZone: z.string().trim().min(1).max(64),
  })
  .strict();
