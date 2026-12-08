/**
 * What a chat message says, rendered from the SAME variables the email of the
 * same template is rendered from. Never more: a chat message carries no field
 * the email does not, and no email address at all.
 *
 * Pure. Rendered by the sender at send time, like the outbox renders mail.
 */

/** The notification templates a person can also receive in chat. */
export const PERSONAL_CHAT_TEMPLATES = [
  // An approval is waiting.
  'automate-stage-opened',
  'automate-reminder',
  'automate-escalated',
  'automate-escalated-past',
  'automate-cancelled',
  // A request was decided.
  'automate-approved',
  'automate-rejected',
  'automate-refused',
  'automate-request-expired',
  // Access is about to end, or ended.
  'automate-expiry-warning',
  'automate-expiry-warning-short',
  'automate-expired',
  // A lifecycle change waits for a second approval. Decided in the console.
  'lifecycle-approval-requested',
] as const;

export type PersonalChatTemplate = (typeof PERSONAL_CHAT_TEMPLATES)[number];

/** The approval messages that carry an Approve button. */
export const APPROVE_BUTTON_TEMPLATES: readonly string[] = [
  'automate-stage-opened',
  'automate-reminder',
  'automate-escalated',
];

/** Channel-level alerts, and the console's test message. */
export type ChatAlertTemplate =
  | 'chat-run-review'
  | 'chat-sync-review'
  | 'chat-change-request'
  | 'chat-incident'
  | 'chat-test';

export function isPersonalChatTemplate(template: string): template is PersonalChatTemplate {
  return (PERSONAL_CHAT_TEMPLATES as readonly string[]).includes(template);
}

/** One message, before it is shaped for a provider. */
export interface ChatMessage {
  title: string;
  lines: string[];
  /** The button that opens Syntra. */
  link: { label: string; url: string } | null;
  /** Present on an approval a person can approve from chat. */
  approve: { requestId: string; denyUrl: string } | null;
}

export const SLACK_APPROVE_ACTION = 'syntra_approve';
export const SLACK_OPEN_ACTION = 'syntra_open';

const base = (publicUrl: string) => publicUrl.replace(/\/$/, '');

/** The portal page where an approver decides, and refuses with a reason. */
export function approvalsUrl(publicUrl: string): string {
  return `${base(publicUrl)}/approvals`;
}

/**
 * Renders one message.
 *
 * Unknown variables render as empty text rather than as `{{name}}`, and a
 * line whose only content was an empty variable is dropped.
 */
export function renderChatMessage(
  template: string,
  vars: Record<string, string>,
  context: { requestId: string | null; publicUrl: string },
): ChatMessage {
  const v = (name: string) => (typeof vars[name] === 'string' ? vars[name]! : '');
  const open = (url: string) => (url === '' ? null : { label: 'Open in Syntra', url });
  const approve =
    APPROVE_BUTTON_TEMPLATES.includes(template) && context.requestId !== null
      ? { requestId: context.requestId, denyUrl: approvalsUrl(context.publicUrl) }
      : null;
  const approvalsLink = open(approvalsUrl(context.publicUrl));

  switch (template) {
    case 'automate-stage-opened':
      return {
        title: 'Approval waiting',
        lines: [
          `${v('requesterName')} asked for ${v('productName')} for ${v('subjectName')}.`,
          v('justification') === '' ? '' : `Why: ${v('justification')}`,
        ].filter(Boolean),
        link: approvalsLink,
        approve,
      };
    case 'automate-reminder':
      return {
        title: 'Still waiting for you',
        lines: [`${v('productName')} for ${v('subjectName')} has waited for your decision since ${v('openedAt')}.`],
        link: approvalsLink,
        approve,
      };
    case 'automate-escalated':
      return {
        title: 'Escalated to you',
        lines: [`${v('productName')} for ${v('subjectName')} passed its ${v('slaHours')}-hour limit.`],
        link: approvalsLink,
        approve,
      };
    case 'automate-escalated-past':
      return {
        title: 'Request escalated',
        lines: [`${v('productName')} for ${v('subjectName')} was escalated to ${v('escalatedTo')}. You can still decide it.`],
        link: approvalsLink,
        approve: null,
      };
    case 'automate-cancelled':
      return {
        title: 'Request withdrawn',
        lines: [`${v('requesterName')} withdrew the request for ${v('productName')}. No decision needed.`],
        link: null,
        approve: null,
      };
    case 'automate-approved':
      return {
        title: 'Request approved',
        lines: [`${v('productName')} was approved by ${v('approverName')}${v('shortenedNote')}.`],
        link: open(v('requestUrl')),
        approve: null,
      };
    case 'automate-rejected':
      return {
        title: 'Request refused',
        lines: [`${v('productName')} was refused by ${v('approverName')}.`, `Reason: ${v('comment')}`],
        link: open(v('requestUrl')),
        approve: null,
      };
    case 'automate-refused':
      return {
        title: 'Request refused',
        lines: [`${v('productName')} for ${v('subjectName')} was refused automatically.`, `Reason: ${v('reason')}`],
        link: open(v('requestUrl')),
        approve: null,
      };
    case 'automate-request-expired':
      return {
        title: 'Request expired',
        lines: [`${v('productName')} was not decided within ${v('expiryHours')} hours. Nothing was granted.`],
        link: open(v('requestUrl')),
        approve: null,
      };
    case 'automate-expiry-warning':
      return {
        title: 'Access ends soon',
        lines: [`${v('subjectName')} holds ${v('productName')} until ${v('endsAt')}. Ask for an extension before then.`],
        link: v('extendUrl') === '' ? null : { label: 'Extend', url: v('extendUrl') },
        approve: null,
      };
    case 'automate-expiry-warning-short':
      return {
        title: 'Access ends soon',
        lines: [`${v('productName')} ends at ${v('endsAt')}. Ask for an extension now.`],
        link: v('extendUrl') === '' ? null : { label: 'Extend', url: v('extendUrl') },
        approve: null,
      };
    case 'automate-expired':
      return {
        title: 'Access ended',
        lines: [`${v('productName')} ended on ${v('endsAt')} and was removed.`],
        link: v('catalogUrl') === '' ? null : { label: 'Open the catalog', url: v('catalogUrl') },
        approve: null,
      };
    case 'lifecycle-approval-requested':
      return {
        title: 'Second approval needed',
        lines: [
          `${v('requesterName')} started a ${v('operationKind')} operation for ${v('personName')}. Nothing has been changed yet.`,
        ],
        link: open(v('operationUrl')),
        approve: null,
      };
    case 'chat-run-review':
      return {
        title: 'Run waiting for review',
        lines: [`Target "${v('targetName')}": ${v('summary')}`],
        link: open(v('url')),
        approve: null,
      };
    case 'chat-sync-review':
      return {
        title: 'Sync waiting for review',
        lines: [`Source "${v('sourceName')}": ${v('summary')}`],
        link: open(v('url')),
        approve: null,
      };
    case 'chat-change-request':
      return {
        title: 'Change waiting for a second administrator',
        lines: [v('summary')],
        link: open(v('url')),
        approve: null,
      };
    case 'chat-incident':
      return {
        title: v('title'),
        lines: [v('detail')].filter(Boolean),
        link: open(v('url')),
        approve: null,
      };
    case 'chat-test':
      return {
        title: 'Test message',
        lines: [`Sent from Syntra by ${v('sentBy')}. Chat delivery works.`],
        link: null,
        approve: null,
      };
    default:
      return { title: template, lines: [], link: null, approve: null };
  }
}

/** Slack mrkdwn treats `&`, `<` and `>` as control characters. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The body of `chat.postMessage` (without `channel`). */
export function toSlack(message: ChatMessage): { text: string; blocks: unknown[] } {
  const body = [`*${escapeSlack(message.title)}*`, ...message.lines.map(escapeSlack)].join('\n');
  const buttons: unknown[] = [];
  if (message.approve) {
    buttons.push({
      type: 'button',
      action_id: SLACK_APPROVE_ACTION,
      style: 'primary',
      text: { type: 'plain_text', text: 'Approve' },
      value: message.approve.requestId,
    });
    buttons.push({
      type: 'button',
      action_id: SLACK_OPEN_ACTION,
      text: { type: 'plain_text', text: 'Deny in Syntra' },
      url: message.approve.denyUrl,
    });
  } else if (message.link) {
    buttons.push({
      type: 'button',
      action_id: SLACK_OPEN_ACTION,
      text: { type: 'plain_text', text: message.link.label },
      url: message.link.url,
    });
  }
  const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: body } }];
  if (buttons.length > 0) blocks.push({ type: 'actions', elements: buttons });
  return {
    // The notification preview and the screen-reader text.
    text: [message.title, ...message.lines].join(': ').slice(0, 300),
    blocks,
  };
}

/**
 * An approval message after the fact: what was asked for, and what happened.
 * Rebuilt from the request, never from the message Slack sent back.
 */
export function slackOutcome(summary: string, outcome: string): { text: string; blocks: unknown[] } {
  return {
    text: `${summary}: ${outcome}`.slice(0, 300),
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: escapeSlack(summary) } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: escapeSlack(outcome) }] },
    ],
  };
}

/** Markdown in an Adaptive Card TextBlock: escape everything it would format. */
export function escapeTeams(text: string): string {
  return text.replace(/([\\`*_[\]()~#<>])/g, '\\$1');
}

/**
 * The body posted to a Teams Workflows ("Post to a channel when a webhook
 * request is received") or incoming-webhook URL: one Adaptive Card.
 */
export function toTeams(message: ChatMessage): Record<string, unknown> {
  const link = message.approve
    ? { label: 'Open in Syntra', url: message.approve.denyUrl }
    : message.link;
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: [
            { type: 'TextBlock', text: escapeTeams(message.title), weight: 'Bolder', wrap: true },
            ...message.lines.map((line) => ({ type: 'TextBlock', text: escapeTeams(line), wrap: true })),
          ],
          actions: link ? [{ type: 'Action.OpenUrl', title: link.label, url: link.url }] : [],
        },
      },
    ],
  };
}
