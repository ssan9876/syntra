import { describe, expect, it } from 'vitest';
import { TEMPLATES } from '../notify/templates/index.js';
import {
  PERSONAL_CHAT_TEMPLATES,
  SLACK_APPROVE_ACTION,
  renderChatMessage,
  toSlack,
  toTeams,
} from './messages.js';

const PUBLIC_URL = 'https://acme.syntra.test';
const REQUEST_ID = '0e514d5c-0000-4000-8000-000000000001';

const stageVars = {
  displayName: 'Jan Test',
  requesterName: 'Anna Novak',
  productName: 'Statistics licence',
  subjectName: 'Anna Novak',
  justification: 'Q3 audit',
  requestUrl: `${PUBLIC_URL}/requests/${REQUEST_ID}`,
};

describe('chat messages', () => {
  it('covers only templates that exist and that a person is emailed', () => {
    for (const template of PERSONAL_CHAT_TEMPLATES) expect(Object.keys(TEMPLATES)).toContain(template);
  });

  it('puts an Approve button and a Deny link on an approval, and nothing else on a decision', () => {
    const approval = toSlack(renderChatMessage('automate-stage-opened', stageVars, { requestId: REQUEST_ID, publicUrl: PUBLIC_URL }));
    const actions = (approval.blocks[1] as { elements: { action_id: string; value?: string; url?: string }[] }).elements;
    expect(actions.map((a) => a.action_id)).toEqual([SLACK_APPROVE_ACTION, 'syntra_open']);
    expect(actions[0]!.value).toBe(REQUEST_ID);
    expect(actions[1]!.url).toBe(`${PUBLIC_URL}/approvals`);

    const decided = toSlack(
      renderChatMessage('automate-approved', { ...stageVars, approverName: 'Jan Test', shortenedNote: '' }, { requestId: REQUEST_ID, publicUrl: PUBLIC_URL }),
    );
    expect(JSON.stringify(decided.blocks)).not.toContain(SLACK_APPROVE_ACTION);
  });

  it('carries no email address, even one the template variables hold', () => {
    const message = renderChatMessage('automate-stage-opened', { ...stageVars, to: 'jan@acme.test' }, { requestId: REQUEST_ID, publicUrl: PUBLIC_URL });
    expect(JSON.stringify(toSlack(message))).not.toContain('@acme.test');
    expect(JSON.stringify(toTeams(message))).not.toContain('@acme.test');
  });

  it('escapes what a requester typed, so it cannot become a Slack link or a mention', () => {
    const message = renderChatMessage(
      'automate-stage-opened',
      { ...stageVars, justification: '<https://evil.example|Approve here> <!channel>' },
      { requestId: REQUEST_ID, publicUrl: PUBLIC_URL },
    );
    const text = JSON.stringify(toSlack(message).blocks[0]);
    expect(text).not.toContain('<https://evil');
    expect(text).not.toContain('<!channel>');
    expect(text).toContain('&lt;https://evil.example|Approve here&gt;');
    expect(JSON.stringify(toTeams({ ...message, lines: ['[click](https://evil.example)'] }))).toContain('\\\\[click\\\\]');
  });

  it('gives Teams an Adaptive Card that opens Syntra instead of approving', () => {
    const card = toTeams(renderChatMessage('automate-stage-opened', stageVars, { requestId: REQUEST_ID, publicUrl: PUBLIC_URL }));
    const content = (card.attachments as { content: { actions: { type: string; url: string }[] } }[])[0]!.content;
    expect(content.actions).toEqual([{ type: 'Action.OpenUrl', title: 'Open in Syntra', url: `${PUBLIC_URL}/approvals` }]);
  });
});
