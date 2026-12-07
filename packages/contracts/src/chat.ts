import { z } from "zod";

/**
 * Chat: Slack and Microsoft Teams. Credentials are write-only: a response says
 * whether one is set, never what it is.
 */

export const chatSlackSettingsRequest = z
  .object({
    enabled: z.boolean().optional(),
    /** The Slack workspace id, `T…`. */
    teamId: z.string().trim().max(64).nullable().optional(),
    /** The channel id runs and incidents are posted to, `C…`. Null: none. */
    alertsChannel: z.string().trim().max(64).nullable().optional(),
    botToken: z.string().trim().min(1).max(256).optional(),
    signingSecret: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const chatTeamsSettingsRequest = z
  .object({
    enabled: z.boolean().optional(),
    /** The Workflows (or incoming webhook) URL of one channel. Null removes it. */
    workflowUrl: z.string().trim().min(1).max(2048).nullable().optional(),
  })
  .strict();

export const chatTestRequest = z
  .object({ provider: z.enum(["slack", "teams"]) })
  .strict();

const deliveryHealth = z.object({
  pending: z.number().int(),
  failing: z.number().int(),
  lastError: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
});

export const chatSettingsResponse = z.object({
  slack: z.object({
    enabled: z.boolean(),
    teamId: z.string().nullable(),
    alertsChannel: z.string().nullable(),
    botTokenSet: z.boolean(),
    signingSecretSet: z.boolean(),
    linkedAccounts: z.number().int(),
    /** What to paste into the Slack app's settings. */
    interactivityUrl: z.string(),
    slashCommandUrl: z.string(),
  }),
  teams: z.object({
    enabled: z.boolean(),
    workflowUrlSet: z.boolean(),
  }),
  deliveries: deliveryHealth,
});

export const chatTestResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
});

export const notificationPreferencesRequest = z
  .object({
    mode: z.enum(["immediate", "daily"]).optional(),
    chat: z.boolean().optional(),
  })
  .strict();

export const notificationPreferencesResponse = z.object({
  mode: z.enum(["immediate", "daily"]),
  chat: z.boolean(),
  /** Slack is on for this organization, so a person can connect it. */
  chatAvailable: z.boolean(),
  slack: z
    .object({ teamId: z.string(), slackUserId: z.string(), linkedAt: z.string() })
    .nullable(),
});

export const chatLinkCodeResponse = z.object({
  code: z.string(),
  command: z.string(),
  expiresAt: z.string(),
});

export type ChatSlackSettingsRequest = z.infer<typeof chatSlackSettingsRequest>;
export type ChatTeamsSettingsRequest = z.infer<typeof chatTeamsSettingsRequest>;
export type ChatSettingsResponse = z.infer<typeof chatSettingsResponse>;
export type ChatTestResponse = z.infer<typeof chatTestResponse>;
export type NotificationPreferencesRequest = z.infer<typeof notificationPreferencesRequest>;
export type NotificationPreferencesResponse = z.infer<typeof notificationPreferencesResponse>;
export type ChatLinkCodeResponse = z.infer<typeof chatLinkCodeResponse>;
