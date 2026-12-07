import {
  chatSettingsResponse,
  chatSlackSettingsRequest,
  chatTeamsSettingsRequest,
  chatTestRequest,
  chatTestResponse,
} from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';

/** The OpenAPI description of the routes in `chat.ts`. See openapi/describe.ts. */
export const chatOpenApi = describeAdminRoutes('Chat', {
  'GET /chat': {
    summary: 'Read the Slack and Teams settings',
    description:
      'Whether Slack and Teams are on, the Slack workspace and alerts channel, whether each credential is set (never its value), how many people connected Slack, the two URLs to paste into the Slack app, and the chat delivery queue: `pending`, `failing` (given up) and the last error.',
    response: chatSettingsResponse,
  },
  'PUT /chat/slack': {
    summary: 'Change the Slack settings',
    description:
      'A credential left out is kept. Turning Slack on needs `teamId`, `botToken` and `signingSecret` all set (`422 invalid-chat-settings` naming the field otherwise). Audited as `chat.slack_configured`, with which credentials changed and never their values.',
    body: chatSlackSettingsRequest,
    writeOnly: ['botToken', 'signingSecret'],
    response: chatSettingsResponse,
  },
  'PUT /chat/teams': {
    summary: 'Change the Teams settings',
    description:
      'The Workflows URL is a credential: it is sealed and never returned. It must be https. `null` removes it. Audited as `chat.teams_configured`.',
    body: chatTeamsSettingsRequest,
    writeOnly: ['workflowUrl'],
    response: chatSettingsResponse,
  },
  'POST /chat/test': {
    summary: 'Send a test message to Slack or Teams',
    description:
      "Slack: to the alerts channel, else to the caller's own connected Slack account, else only checks the bot token. Teams: to the configured channel. Answers `ok` and one line. Audited as `chat.test_message`.",
    body: chatTestRequest,
    response: chatTestResponse,
  },
});
