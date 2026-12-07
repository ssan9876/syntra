# Approve in Slack, get alerts in Teams

Syntra can send what it emails to approvers and requesters to Slack as well,
with an **Approve** button, and post runs waiting for review and incidents to
a Slack or Microsoft Teams channel. Both are off until you turn them on.

**You need:**

- `tenant.manage` in the console.
- A Slack workspace where you can create an app, or a Teams channel where you
  can add a workflow.
- Syntra reachable from Slack over HTTPS at your organization's own address
  (the one people sign in at). Teams needs no inbound access.

Slack and Teams support is **Untested** against the real services; see
[Compatibility](../compatibility.md#notifications).

## What goes where

| What | Slack | Teams |
|---|---|---|
| Approval waiting, reminder, escalation | Direct message with **Approve** and **Deny in Syntra** | No |
| Request decided, refused, cancelled or expired | Direct message | No |
| Access about to end, and ended | Direct message | No |
| Provisioning or sync run waiting for review | Alerts channel | The workflow's channel |
| Privileged change waiting for approval | Alerts channel | The workflow's channel |
| New incident | Alerts channel | The workflow's channel |

- **Direct messages** go only to people who connected their own Slack account
  and turned on **Also send to Slack** under **Security** in the portal.
  Email still goes out as before.
- A message carries the names and products the email carries, never an email
  address.
- Only items that start after the channel is set are posted. An incident is
  posted once; it is posted again only if it clears and comes back.
- Delivery is tried 6 times over about 7 hours. Messages that gave up are
  counted on **Settings → Slack and Teams**.
- With `SYNTRA_DEMO=true`, nothing is sent.

## 1. Create the Slack app

1. Open **Administration → Settings → Slack and Teams** and copy the two
   URLs under the Slack fields: **Interactivity request URL** and
   **/syntra command request URL**. They use the address you opened the
   console at.
2. Go to <https://api.slack.com/apps>, choose **Create New App → From a
   manifest**, pick the workspace and paste the manifest below, with the two
   URLs in place.

```yaml
display_information:
  name: Syntra
  description: Access requests and approvals
features:
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: true
  bot_user:
    display_name: Syntra
    always_online: false
  slash_commands:
    - command: /syntra
      url: https://id.example.com/api/chat/slack/commands
      description: Connect your Slack account to Syntra
      usage_hint: link ABCD-EFGH
      should_escape: false
oauth_config:
  scopes:
    bot:
      - chat:write
      - commands
settings:
  interactivity:
    is_enabled: true
    request_url: https://id.example.com/api/chat/slack/interactions
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

3. **Install to Workspace**. Copy the **Bot User OAuth Token** (`xoxb-…`)
   from **OAuth & Permissions**, and the **Signing Secret** from **Basic
   Information**.
4. To get alerts in a channel, invite the app to it (`/invite @Syntra`) and
   copy the channel ID from the channel's details (`C…`).

The workspace ID (`T…`) is in the workspace's URL in a browser
(`app.slack.com/client/T…/…`).

## 2. Turn Slack on in Syntra

1. On **Settings → Slack and Teams**, fill in **Workspace ID**, **Bot
   token**, **Signing secret** and, for alerts, **Channel ID for runs and
   incidents**.
2. Tick **Send to Slack** and **Save**. The token and secret are stored
   sealed and are never shown again; leave the fields empty to keep them.
3. **Send test message**. With a channel set it goes to the channel;
   without one, to your own connected Slack account, or only checks the
   token.

## 3. Each person connects their own Slack account

People do this themselves, signed in to the portal:

1. **Security → Notifications → Connect Slack**. This needs a second factor
   from the last 10 minutes; Syntra asks you to sign in again otherwise.
2. Syntra shows a command such as `/syntra link ABCD-EFGH`. Type it into
   any Slack conversation within 10 minutes. Slack answers
   `Connected to Syntra as jan.`
3. Tick **Also send to Slack**.

The code goes one way: Syntra shows it to the signed-in person, and Slack
sends it back. Syntra never matches a Slack account to a person by email
address or name. `/syntra unlink` in Slack, or **Disconnect** in the portal,
removes the link.

## Approving from Slack

**Approve** makes the same decision as **Approve** under **Approvals** in the
portal, as the connected person, with the same checks: the person must be an
approver on the open stage, cannot approve a request they raised or that is
for them, and their account must be active. The audit event
`automate.request.decide` carries `decidedVia: slack`.

- **Deny in Syntra** opens **Approvals**, because a refusal needs a reason.
- If the request was already decided, the message changes to say how and by
  whom (`Already decided: approved by Jan Test.`).
- A refused press is answered only to the person who pressed it, and is
  audited as `chat.slack_decision_refused`.
- Privileged changes and lifecycle approvals get a link only.

Slack's requests are checked against the signing secret of the organization
whose address they were sent to, and refused when the signature does not
match, the timestamp is more than 5 minutes off, or the workspace ID differs
from the one saved. Each Slack user can press 20 times a minute.

## Teams

Teams gets channel alerts only, with an **Open in Syntra** link. Approving
from Teams is not available.

1. In the Teams channel, open **Workflows** and add **Post to a channel when
   a webhook request is received**. Copy the URL it shows.
2. On **Settings → Slack and Teams**, paste it into **Workflow URL**, tick
   **Send to Teams** and **Save**. The URL is stored sealed and works like a
   password: anyone with it can post to the channel.
3. **Send test message**.

An older Office 365 connector (incoming webhook) URL also works, while
Microsoft still accepts them.

## When something does not arrive

| You see | Check |
|---|---|
| `invalid_auth`, `token_revoked` | The bot token. Reinstall the app and paste the new token. |
| `not_in_channel`, `channel_not_found` | Invite the app to the alerts channel, or correct the channel ID. |
| `Slack account no longer connected.` | The person disconnected; they can connect again. |
| `Slack is turned off.` | **Send to Slack** was turned off while messages were waiting. |
| The **Approve** button answers with an error in Slack | The interactivity URL: it must be the organization's own address, over HTTPS. |
| `Your Slack account is not connected to Syntra.` | The person pressing has not connected Slack (step 3). |
