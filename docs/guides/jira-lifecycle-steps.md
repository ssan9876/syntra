# Hand lifecycle steps to Jira

When a joiner, mover or leaver reaches a target whose read-back cannot prove
the change, the target step waits for a person to check the target by hand.
This guide opens a Jira issue for each such step and closes the step in
Syntra when the issue is resolved.

!!! warning "Not yet checked against a live Jira Cloud instance"
    The Jira Cloud steps, field names and script APIs in this guide have not
    been checked on a live instance yet. Check each one on yours.

**Set `PUBLIC_URL` on the Syntra API** to the address people and the ticket
system reach it on, for example `https://id.contoso.com`. Without it,
`consoleUrl` and `outcomeUrl` in the webhook are relative paths
(`/admin/lifecycle-operations/…`) and the links in the ticket do not work.

**You need:** Jira Cloud with Automation, a Jira project to hold the issues,
`rbac.manage`, `token.manage` and `tenant.manage` in Syntra, and somewhere to
run a small relay (a container, a function or a VM) that Syntra can reach.

## How it fits together

1. The step starts waiting. Syntra sends one `lifecycle-step-manual` webhook
   for it, signed with the endpoint's secret: once per attempt. A retry of
   the operation that leaves the step waiting again sends a new one, with
   the next `attempt`.
2. The relay checks the signature and forwards the body to a Jira Automation
   incoming webhook, which creates the issue.
3. Somebody checks the target and resolves the issue. A second automation rule
   calls `POST /api/admin/lifecycle-operations/:id/steps/:stepId/outcome`.
4. Syntra sets the step to **Manual work** (`manual`), as **Confirm by hand**
   does in the console, and the operation completes.

The relay is there because Jira Automation cannot check an HMAC signature.
Without it, anybody who learns the incoming webhook URL can open issues in
your project.

## 1. A service account and a token for Jira

1. **Roles → New role**. **Name**: `Ticket system`. Permission:
   `lifecycle.steps`. Nothing else.
2. **Users → New user**, **Person → No person — service account**. Login
   `jira-automation`, display name `Jira`. The display name is written on the
   step, for example `Completed by Jira: …`.
3. **Roles →** `Ticket system`, and assign it to `jira-automation`.
4. Issue a token scoped to `lifecycle.steps` only, over the API (the scope
   list is not on the console form yet):

    ```sh
    curl -sS https://id.contoso.com/api/admin/users/<account id>/tokens \
      -H "Cookie: syntra_session=<your console session>" \
      -H "Content-Type: application/json" \
      -d '{"name":"Jira Automation","scopes":["lifecycle.steps"],"expiresAt":"2027-12-01T00:00:00Z"}'
    ```

    The answer holds `token` (`syntra_pat_…`) once. Keep it for step 4.

A token with no scopes acts with the account's whole role. With the role above
that is still only `lifecycle.steps`, but the explicit scope keeps it that way
if somebody widens the role later.

## 2. The Jira rule that creates the issue

1. In the Jira project, **Project settings → Automation → Create rule**.
2. Trigger: **Incoming webhook**. Copy the **webhook URL** and the **secret**
   Jira shows. Leave **Execute this automation rule with** on *No issues from
   the webhook*.
3. Action: **Create issue**. Issue type **Task**, and:
    - **Summary**: `{{webhookData.data.operationKind}} {{webhookData.data.personName}}: {{webhookData.data.stepName}}`
    - **Description**:

        ```text
        Check {{webhookData.data.targetName}} by hand for {{webhookData.data.personName}}.

        {{webhookData.data.message}}

        Syntra: {{webhookData.data.consoleUrl}}
        Due: {{webhookData.data.dueAt}}
        ```

    - **Due date**: `{{webhookData.data.dueAt.toDate}}` (empty when the
      lifecycle policy sets no service level).
    - A short-text custom field **Syntra outcome URL**:
      `{{webhookData.data.outcomeUrl}}`.
    - A number custom field **Syntra attempt**:
      `{{webhookData.data.attempt}}`. Syntra refuses an outcome without the
      attempt the ticket was opened for.
4. Name the rule `Syntra: open lifecycle step` and turn it on.

## 3. The relay that checks the signature

Every delivery carries these headers:

| Header | Value |
|---|---|
| `X-Syntra-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` |
| `X-Syntra-Event` | `lifecycle-step-manual` |
| `X-Syntra-Delivery` | The delivery id, also `id` in the body. The same on every retry |

`v1` is the HMAC-SHA256, keyed with the endpoint's signing secret
(`whsec_…`), of `<t>.<raw body>`: the timestamp, a full stop, then the body
bytes exactly as received. Refuse the delivery when the digest differs or `t`
is more than 300 seconds from your clock in either direction.

A relay in Node.js 20 or later, with no dependencies:

```js
// relay.mjs: SYNTRA_SECRET, JIRA_WEBHOOK_URL and JIRA_WEBHOOK_SECRET in the environment.
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 300;

function verify(secret, body, header, now = Date.now()) {
  const parts = Object.fromEntries(
    (header ?? '').split(',').map((part) => part.trim().split('=', 2)),
  );
  if (!/^\d+$/.test(parts.t ?? '') || !/^[0-9a-f]+$/i.test(parts.v1 ?? '')) return false;
  if (Math.abs(Math.floor(now / 1000) - Number(parts.t)) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${parts.t}.${body}`).digest('hex'));
  const given = Buffer.from(parts.v1);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString('utf8');
  if (!verify(process.env.SYNTRA_SECRET, body, req.headers['x-syntra-signature'])) {
    res.writeHead(401).end();
    return;
  }
  if (req.headers['x-syntra-event'] !== 'lifecycle-step-manual') {
    res.writeHead(204).end();
    return;
  }
  const forwarded = await fetch(process.env.JIRA_WEBHOOK_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Automation-Webhook-Token': process.env.JIRA_WEBHOOK_SECRET,
    },
    body,
  });
  // A 5xx makes Syntra retry; a 4xx stops it. Pass Jira's answer through.
  res.writeHead(forwarded.ok ? 200 : forwarded.status >= 500 ? 502 : 400).end();
}).listen(8080);
```

Verify against the raw bytes. Parsing the JSON and serialising it again
changes the bytes and the signature no longer matches.

Syntra retries a delivery that fails with a network error, a 3xx, 408, 429 or
5xx after 30 s, 2 min, 10 min, 1 h and 6 h, then gives up and records
`notify.webhook_abandoned`. A 4xx other than 408 and 429 stops it at once.
A retried delivery has the same `X-Syntra-Delivery`, so a relay that sees
the same id twice can drop the second.

Run the relay where Syntra can reach it over HTTPS.

## 4. The webhook endpoint in Syntra

1. **Settings → Webhooks → New endpoint**.
2. **Name**: `Jira`. **Address**: the relay's URL.
3. Under **Send**, tick **Lifecycle steps for a person** only.
4. **Create and show secret**. Put the `whsec_…` value in the relay's
   `SYNTRA_SECRET`.

## 5. The Jira rule that closes the step

1. **Create rule**. Trigger: **Work item transitioned**, to `Done`.
2. Condition: **Syntra outcome URL** is not empty.
3. Action: **Send web request**.
    - **Web request URL**: `{{issue.Syntra outcome URL}}`
    - **HTTP method**: `POST`
    - **Headers**: `Authorization` = `Bearer syntra_pat_…` (mark it hidden),
      `Content-Type` = `application/json`
    - **Web request body**: *Custom data*:

        ```json
        {"outcome": "completed", "attempt": {{issue.Syntra attempt}}, "note": "{{issue.key}} resolved by {{initiator.displayName}}"}
        ```

    - Tick **Delay execution of subsequent rule actions until we've received
      a response**, so a refusal shows in the rule's audit log.
4. Name it `Syntra: close lifecycle step` and turn it on.

For an issue resolved as *Won't do*, add a second rule, or a branch on the
resolution, that sends `{"outcome": "failed", "attempt": …, "note": "…"}`. A failed step
fails the operation and its owner is told.

Atlassian calls Syntra from its own cloud, so the Syntra API has to be
reachable from the internet for this rule, at least for
`/api/admin/lifecycle-operations/*/steps/*/outcome`.

## What Syntra answers

| Answer | Meaning |
|---|---|
| `200`, `"changed": true` | Step settled. The operation's **Case history** shows the note; **Activity** shows `lifecycle.step.completed` or `lifecycle.step.failed` |
| `200`, `"changed": false` | The step already had this outcome. Nothing was written. Safe to repeat |
| `409 step-outcome-conflict` | The step was settled the other way, in the console or by a later read-back, or is not waiting. `outcome` in the answer says which |
| `409 step-outcome-conflict` with `attempt` | The ticket is for an earlier attempt. The operation was retried and a new ticket was opened for the current attempt; close this one without calling Syntra |
| `403` | The token lacks `lifecycle.steps`, or its account's role does |
| `404` | No such step in this tenant |

The full payload of the webhook, and the endpoint, are in the API document at
`/api/openapi.json` under **Lifecycle operations**.

## Check it

1. On a test target whose read-back you can break, start a leaver.
2. When the operation shows **Read-back incomplete; check by hand**, a Jira
   issue appears.
3. Resolve the issue. The step shows **Manual work** with
   `Completed by Jira: …`, and the operation is **Completed**.
