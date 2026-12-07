import { z } from 'zod';

/**
 * Role mining: suggested rules from the access people already hold. The
 * ranges match the check constraint in migration `20261209120000_role_mining`.
 */
export const roleMiningSettingsBody = z
  .object({
    minGroupSize: z.number().int().min(3).max(10000),
    minConfidencePercent: z.number().int().min(50).max(100),
    minSupport: z.number().int().min(1).max(10000),
    includePairs: z.boolean(),
    runAfterSnapshot: z.boolean(),
  })
  .partial()
  .strict();
export type RoleMiningSettingsBody = z.infer<typeof roleMiningSettingsBody>;

export const dismissSuggestionBody = z
  .object({
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export const suggestionPeopleQuery = z.object({
  /** `gain`: only the people who lack something the suggestion grants. */
  show: z.enum(['gain', 'all']).default('gain'),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
