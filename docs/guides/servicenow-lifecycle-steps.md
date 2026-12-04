# Hand lifecycle steps to ServiceNow

When a joiner, mover or leaver reaches a target whose read-back cannot prove
the change, the target step waits for a person to check the target by hand.
This guide opens a ServiceNow task for each such step and closes the step in
Syntra when the task is closed.

!!! warning "Not yet checked against a live ServiceNow instance"
    The ServiceNow steps, field names and script APIs in this guide have not
    been checked on a live instance yet. Check each one on yours.

**Set `PUBLIC_URL` on the Syntra API** to the address people and the ticket
system reach it on, for example `https://id.contoso.com`. Without it,
`consoleUrl` and `outcomeUrl` in the webhook are relative paths
(`/admin/lifecycle-operations/…`) and the links in the ticket do not work.

**You need:** a ServiceNow instance where you can create a Scripted REST API
and a business rule (`admin`), `rbac.manage`, `token.manage` and
`tenant.manage` in Syntra, and a network path from Syntra to the instance and
back.

## How it fits together

1. The step starts waiting. Syntra sends one `lifecycle-step-manual` webhook
   for it, signed with the endpoint's secret: once per attempt. A retry of
   the operation that leaves the step waiting again sends a new one, with
   the next `attempt`.
2. A Scripted REST API on the instance checks the signature and creates an
   incident with `correlation_id` set to the operation, step and attempt.
3. Somebody checks the target and resolves the incident. A business rule
   calls `POST /api/admin/lifecycle-operations/:id/steps/:stepId/outcome`.
4. Syntra sets the step to **Manual work** (`manual`), as **Confirm by hand**
   does in the console, and the operation completes.

The examples use the Incident table. Any table extending Task works the same
way: a Catalog Task (`sc_task`) under an HR or IT fulfilment group is common.

## 1. A service account and a token for ServiceNow

1. **Roles → New role**. **Name**: `Ticket system`. Permission:
   `lifecycle.steps`. Nothing else.
2. **Users → New user**, **Person → No person — service account**. Login
   `servicenow`, display name `ServiceNow`. The display name is written on the
   step, for example `Completed by ServiceNow: …`.
3. **Roles →** `Ticket system`, and assign it to `servicenow`.
4. Issue a token scoped to `lifecycle.steps` only, over the API (the scope
   list is not on the console form yet):

    ```sh
    curl -sS https://id.contoso.com/api/admin/users/<account id>/tokens \
      -H "Cookie: syntra_session=<your console session>" \
      -H "Content-Type: application/json" \
      -d '{"name":"ServiceNow","scopes":["lifecycle.steps"],"expiresAt":"2027-12-01T00:00:00Z"}'
    ```

    The answer holds `token` (`syntra_pat_…`) once. Keep it for step 4.

## 2. Three system properties

**System Properties → New**, three times:

| Name | Type | Value |
|---|---|---|
| `syntra.webhook_secret` | `password2` | The endpoint's `whsec_…` secret, from step 3 |
| `syntra.api_token` | `password2` | The `syntra_pat_…` token from step 1 |
| `syntra.base_url` | `string` | The address the Syntra API answers on, for example `https://id.contoso.com` |

The scripts below read them with `gs.getProperty`. If your instance keeps
integration secrets in **Connections & Credentials**, read them from there
instead.

## 3. The webhook endpoint in Syntra

1. **Settings → Webhooks → New endpoint**.
2. **Name**: `ServiceNow`. **Address**:
   `https://<instance>.service-now.com/api/<namespace>/syntra/lifecycle-step`
   (the API you create in step 4).
3. Under **Send**, tick **Lifecycle steps for a person** only.
4. **Create and show secret**. Put the `whsec_…` value in
   `syntra.webhook_secret`.

## 4. The Scripted REST API that opens the incident

**System Web Services → Scripted REST APIs → New**. **Name** `Syntra`,
**API ID** `syntra`. Then a resource:

- **Name** `lifecycle-step`, **HTTP method** `POST`, **Relative path**
  `/lifecycle-step`.
- Untick **Requires authentication**. The signature is the authentication:
  Syntra sends no ServiceNow credential.

Every delivery carries these headers:

| Header | Value |
|---|---|
| `X-Syntra-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` |
| `X-Syntra-Event` | `lifecycle-step-manual` |
| `X-Syntra-Delivery` | The delivery id, also `id` in the body. The same on every retry |

`v1` is the HMAC-SHA256, keyed with the endpoint's signing secret, of
`<t>.<raw body>`: the timestamp, a full stop, then the body exactly as
received. Refuse the delivery when the digest differs or `t` is more than
300 seconds from the instance clock in either direction.

The resource script:

```js
(function process(request, response) {
  var TOLERANCE_SECONDS = 300;
  var body = request.body.dataString; // the raw body; do not re-serialise it
  var header = String(request.getHeader('x-syntra-signature') || '');

  if (!syntraVerify(gs.getProperty('syntra.webhook_secret'), body, header, TOLERANCE_SECONDS)) {
    response.setStatus(401);
    return;
  }
  if (String(request.getHeader('x-syntra-event')) !== 'lifecycle-step-manual') {
    response.setStatus(204);
    return;
  }

  var delivery = JSON.parse(body);
  var d = delivery.data;
  var correlation = d.operationId + ':' + d.stepId + ':' + d.attempt;

  // One incident per step and attempt. A retried delivery after a lost
  // answer lands here and finds the incident.
  var existing = new GlideRecord('incident');
  existing.addQuery('correlation_id', correlation);
  existing.query();
  if (existing.next()) {
    response.setStatus(200);
    return;
  }

  var inc = new GlideRecord('incident');
  inc.initialize();
  inc.short_description = d.operationKind + ' ' + (d.personName || '') + ': ' + d.stepName;
  inc.description =
    'Check ' + (d.targetName || 'the target') + ' by hand for ' + (d.personName || 'this person') + '.\n\n' +
    (d.message || '') + '\n\nSyntra: ' + d.consoleUrl +
    (d.dueAt ? '\nDue: ' + d.dueAt : '');
  inc.correlation_id = correlation;
  inc.correlation_display = 'Syntra';
  inc.insert();
  response.setStatus(201);
})(request, response);

/** True when `header` is a valid signature over `body` made within `tolerance` seconds. */
function syntraVerify(secret, body, header, tolerance) {
  var t = null;
  var v1 = null;
  header.split(',').forEach(function (part) {
    var eq = part.indexOf('=');
    if (eq < 0) return;
    var key = part.slice(0, eq).trim();
    var value = part.slice(eq + 1).trim();
    if (key === 't' && /^\d+$/.test(value)) t = value;
    if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) v1 = value.toLowerCase();
  });
  if (!secret || t === null || v1 === null) return false;

  var now = Math.floor(new GlideDateTime().getNumericValue() / 1000);
  if (Math.abs(now - parseInt(t, 10)) > tolerance) return false;

  // generateMac takes a Base64 key and returns a Base64 digest.
  var mac = new GlideCertificateEncryption().generateMac(gs.base64Encode(secret), 'HmacSHA256', t + '.' + body);
  var expected = syntraHexToBase64(v1);
  if (mac.length !== expected.length) return false;
  var diff = 0;
  for (var i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function syntraHexToBase64(hex) {
  var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var bytes = [];
  for (var i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.substr(i, 2), 16));
  var out = '';
  for (var j = 0; j < bytes.length; j += 3) {
    var n = (bytes[j] << 16) | ((bytes[j + 1] || 0) << 8) | (bytes[j + 2] || 0);
    out += alphabet.charAt((n >> 18) & 63) + alphabet.charAt((n >> 12) & 63);
    out += j + 1 < bytes.length ? alphabet.charAt((n >> 6) & 63) : '=';
    out += j + 2 < bytes.length ? alphabet.charAt(n & 63) : '=';
  }
  return out;
}
```

Syntra retries a delivery that fails with a network error, a 3xx, 408, 429 or
5xx after 30 s, 2 min, 10 min, 1 h and 6 h, then gives up and records
`notify.webhook_abandoned`. The `401` above is a 4xx, so a delivery with a
bad signature is not retried.

## 5. The business rule that closes the step

**System Definition → Business Rules → New**:

- **Table** `incident`, **When** `after`, **Update** ticked, **Advanced**
  ticked.
- **Condition**: `current.correlation_display == 'Syntra' && current.state.changesTo(6)`
  (6 is *Resolved* on a default instance).

```js
(function executeRule(current, previous) {
  var ids = String(current.correlation_id).split(':');
  if (ids.length !== 3) return;
  var base = gs.getProperty('syntra.base_url');
  // A resolution code your instance uses for "could not be done" fails the step.
  var failed = String(current.close_code) === 'Not Solved (Not Reproducible)';

  var call = new sn_ws.RESTMessageV2();
  call.setHttpMethod('post');
  call.setEndpoint(base + '/api/admin/lifecycle-operations/' + ids[0] + '/steps/' + ids[1] + '/outcome');
  call.setRequestHeader('Authorization', 'Bearer ' + gs.getProperty('syntra.api_token'));
  call.setRequestHeader('Content-Type', 'application/json');
  call.setRequestBody(JSON.stringify({
    outcome: failed ? 'failed' : 'completed',
    attempt: parseInt(ids[2], 10),
    note: current.number + ' ' + (current.close_notes || '').substring(0, 1500),
  }));
  var answer = call.execute();
  var status = answer.getStatusCode();
  if (status !== 200) {
    current.work_notes = 'Syntra refused the outcome (HTTP ' + status + '): ' + answer.getBody();
    current.setWorkflow(false);
    current.update();
  }
})(current, previous);
```

For an instance that reaches Syntra through a MID Server, add
`call.setMIDServer('<mid server name>')`.

With **Flow Designer** and IntegrationHub instead, use a flow triggered on the
same condition and a **REST** step with the same URL, header and body.

## What Syntra answers

| Answer | Meaning |
|---|---|
| `200`, `"changed": true` | Step settled. The operation's **Case history** shows the note; **Activity** shows `lifecycle.step.completed` or `lifecycle.step.failed` |
| `200`, `"changed": false` | The step already had this outcome. Nothing was written. Safe to repeat |
| `409 step-outcome-conflict` | The step was settled the other way, in the console or by a later read-back, or is not waiting. `outcome` in the answer says which |
| `409 step-outcome-conflict` with `attempt` | The ticket is for an earlier attempt. The operation was retried and a new ticket was opened for the current attempt; close this one without calling Syntra |
| `403` | The token lacks `lifecycle.steps`, or its account's role does |
| `404` | No such step in this tenant |

The full webhook payload and the endpoint are in the API document at
`/api/openapi.json` under **Lifecycle operations**.

## Check it

1. On a test target whose read-back you can break, start a leaver.
2. When the operation shows **Read-back incomplete; check by hand**, an
   incident appears with **Correlation display** `Syntra`.
3. Resolve the incident. The step shows **Manual work** with
   `Completed by ServiceNow: …`, and the operation is **Completed**.
