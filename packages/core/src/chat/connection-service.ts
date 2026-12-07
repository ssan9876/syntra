import type { TenantClient } from '@syntra/db';
import { currentTenant } from '../tenant-context.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { deleteSecret, getSecret, putSecret } from '../vault/vault-service.js';
import { assertOutboundUrl } from '../net/outbound.js';

/** Where each chat credential is filed in the vault. One of each per tenant. */
export const CHAT_SECRET = {
  slackBotToken: 'chat:slack:bot-token',
  slackSigningSecret: 'chat:slack:signing-secret',
  teamsWorkflowUrl: 'chat:teams:workflow-url',
} as const;

export class ChatConnectionError extends Error {
  constructor(
    /** The request field the problem is about. */
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'ChatConnectionError';
  }
}

/** What a settings screen may read. Never a credential: only whether one is set. */
export interface ChatConnectionView {
  slack: {
    enabled: boolean;
    teamId: string | null;
    alertsChannel: string | null;
    botTokenSet: boolean;
    signingSecretSet: boolean;
  };
  teams: {
    enabled: boolean;
    workflowUrlSet: boolean;
  };
}

export interface SlackSettingsPatch {
  enabled?: boolean | undefined;
  teamId?: string | null | undefined;
  alertsChannel?: string | null | undefined;
  botToken?: string | undefined;
  signingSecret?: string | undefined;
}

export interface TeamsSettingsPatch {
  enabled?: boolean | undefined;
  workflowUrl?: string | null | undefined;
}

async function secretSet(tx: TenantClient, name: string): Promise<boolean> {
  return (await tx.secret.count({ where: { name } })) > 0;
}

export async function readChatConnection(tx: TenantClient): Promise<ChatConnectionView> {
  const row = await tx.chatConnection.findFirst();
  const [botTokenSet, signingSecretSet, workflowUrlSet] = await Promise.all([
    secretSet(tx, CHAT_SECRET.slackBotToken),
    secretSet(tx, CHAT_SECRET.slackSigningSecret),
    secretSet(tx, CHAT_SECRET.teamsWorkflowUrl),
  ]);
  return {
    slack: {
      enabled: row?.slackEnabled ?? false,
      teamId: row?.slackTeamId ?? null,
      alertsChannel: row?.slackAlertsChannel ?? null,
      botTokenSet,
      signingSecretSet,
    },
    teams: { enabled: row?.teamsEnabled ?? false, workflowUrlSet },
  };
}

async function upsertRow(
  tx: TenantClient,
  data: {
    slackEnabled?: boolean;
    slackTeamId?: string | null;
    slackAlertsChannel?: string | null;
    teamsEnabled?: boolean;
    alertsSince?: Date;
  },
): Promise<void> {
  const tenantId = await currentTenant(tx);
  await tx.chatConnection.upsert({
    where: { tenantId },
    create: { tenantId, ...data },
    update: data,
  });
}

/**
 * Saves the Slack half. A credential left out is kept; one given replaces the
 * stored one. Turning Slack on needs the workspace id, the bot token and the
 * signing secret all present.
 */
export async function saveSlackSettings(
  tx: TenantClient,
  provider: MasterKeyProvider,
  patch: SlackSettingsPatch,
  now: Date = new Date(),
): Promise<ChatConnectionView> {
  if (patch.botToken !== undefined) {
    if (!/^xoxb-[A-Za-z0-9-]{10,250}$/.test(patch.botToken)) {
      throw new ChatConnectionError('botToken', 'Bot token must start with xoxb-.');
    }
    await putSecret(tx, provider, CHAT_SECRET.slackBotToken, patch.botToken);
  }
  if (patch.signingSecret !== undefined) {
    if (!/^[A-Za-z0-9-]{16,128}$/.test(patch.signingSecret)) {
      throw new ChatConnectionError('signingSecret', 'Signing secret must be the value from Basic Information in the Slack app.');
    }
    await putSecret(tx, provider, CHAT_SECRET.slackSigningSecret, patch.signingSecret);
  }
  if (patch.teamId != null && !/^T[A-Z0-9]{2,30}$/.test(patch.teamId)) {
    throw new ChatConnectionError('teamId', 'Workspace ID must look like T0123456789.');
  }
  if (patch.alertsChannel != null && !/^[CG][A-Z0-9]{2,30}$/.test(patch.alertsChannel)) {
    throw new ChatConnectionError('alertsChannel', 'Alerts channel ID must look like C0123456789.');
  }

  const before = await readChatConnection(tx);
  const enabled = patch.enabled ?? before.slack.enabled;
  const teamId = patch.teamId === undefined ? before.slack.teamId : patch.teamId;
  if (enabled) {
    if (teamId === null) throw new ChatConnectionError('teamId', 'Add the workspace ID before turning Slack on.');
    if (!(await secretSet(tx, CHAT_SECRET.slackBotToken))) {
      throw new ChatConnectionError('botToken', 'Add the bot token before turning Slack on.');
    }
    if (!(await secretSet(tx, CHAT_SECRET.slackSigningSecret))) {
      throw new ChatConnectionError('signingSecret', 'Add the signing secret before turning Slack on.');
    }
  }
  const alertsChannel = patch.alertsChannel === undefined ? before.slack.alertsChannel : patch.alertsChannel;
  const alertsTurnedOn = alertsChannel !== null && alertsChannel !== before.slack.alertsChannel;
  await upsertRow(tx, {
    slackEnabled: enabled,
    slackTeamId: teamId,
    slackAlertsChannel: alertsChannel,
    ...(alertsTurnedOn || (enabled && !before.slack.enabled) ? { alertsSince: now } : {}),
  });
  return readChatConnection(tx);
}

/**
 * Saves the Teams half. The Workflows URL is a credential: anybody holding it
 * can post to the channel, so it is sealed like the Slack token and must be
 * https.
 */
export async function saveTeamsSettings(
  tx: TenantClient,
  provider: MasterKeyProvider,
  patch: TeamsSettingsPatch,
  options: { allowPrivateNetworks: boolean },
  now: Date = new Date(),
): Promise<ChatConnectionView> {
  if (patch.workflowUrl === null) {
    await deleteSecret(tx, CHAT_SECRET.teamsWorkflowUrl);
  } else if (patch.workflowUrl !== undefined) {
    let url: URL;
    try {
      url = new URL(patch.workflowUrl);
    } catch {
      throw new ChatConnectionError('workflowUrl', 'Workflow URL is not a URL.');
    }
    if (url.protocol !== 'https:') throw new ChatConnectionError('workflowUrl', 'Workflow URL must start with https://.');
    try {
      await assertOutboundUrl(patch.workflowUrl, { allowPrivateAddresses: options.allowPrivateNetworks });
    } catch (cause) {
      throw new ChatConnectionError('workflowUrl', cause instanceof Error ? cause.message : String(cause));
    }
    await putSecret(tx, provider, CHAT_SECRET.teamsWorkflowUrl, patch.workflowUrl);
  }

  const before = await readChatConnection(tx);
  const enabled = patch.enabled ?? before.teams.enabled;
  if (enabled && !(await secretSet(tx, CHAT_SECRET.teamsWorkflowUrl))) {
    throw new ChatConnectionError('workflowUrl', 'Add the workflow URL before turning Teams on.');
  }
  await upsertRow(tx, {
    teamsEnabled: enabled,
    ...(enabled && !before.teams.enabled ? { alertsSince: now } : {}),
  });
  return readChatConnection(tx);
}

/** Internal: the Slack credentials, for the sender and the inbound route. */
export async function slackCredentials(
  tx: TenantClient,
  provider: MasterKeyProvider,
): Promise<{ teamId: string; botToken: string; signingSecret: string; alertsChannel: string | null } | null> {
  const row = await tx.chatConnection.findFirst();
  if (!row?.slackEnabled || row.slackTeamId === null) return null;
  const [botToken, signingSecret] = await Promise.all([
    getSecret(tx, provider, CHAT_SECRET.slackBotToken),
    getSecret(tx, provider, CHAT_SECRET.slackSigningSecret),
  ]);
  if (botToken === null || signingSecret === null) return null;
  return { teamId: row.slackTeamId, botToken, signingSecret, alertsChannel: row.slackAlertsChannel };
}

/** Internal: the Teams Workflows URL, when Teams is on. */
export async function teamsWorkflowUrl(tx: TenantClient, provider: MasterKeyProvider): Promise<string | null> {
  const row = await tx.chatConnection.findFirst();
  if (!row?.teamsEnabled) return null;
  return getSecret(tx, provider, CHAT_SECRET.teamsWorkflowUrl);
}
