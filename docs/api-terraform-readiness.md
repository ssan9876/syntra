# Administration API: Terraform readiness

An audit of the administration API against what a Terraform or OpenTofu
provider needs, the fixes made in Syntra, the decisions on what was left, and the mapping
the provider (`terraform-provider-syntra/` in this repository) is written from.

All routes below are under `/api/admin` and are described in
`apps/api/openapi.json` (served at `/api/openapi.json`). The provider
authenticates with an API token (`Authorization: Bearer syntra_pat_…`); the
token's scopes must include the permission each route lists. The provider needs
contract version 1.1.1 or later (`info.version` in the document).

## Criteria

| # | Criterion | What the provider does with it |
|---|---|---|
| C1 | Create returns the id | Stores it as the resource id. |
| C2 | Read by id returns every field create and update accept | Refreshes state; a missing field is a diff on every plan. |
| C3 | Update by id is idempotent | Applying the same configuration twice changes nothing. |
| C4 | Delete by id, then 404 on read | Destroy; a 404 on refresh removes the resource from state. |
| C5 | Secrets are `writeOnly` and never returned | Marks them sensitive; keeps the value from the configuration. |
| C6 | Server-set fields are `readOnly` | Marks them computed. |
| C7 | Stable ids | The id never changes for the life of the object. |
| C8 | No field changes on every read | Otherwise every plan shows a change. |
| C9 | Lookup by a unique natural key | `terraform import` and data sources by name. |
| C10 | Held-for-approval answer documented | Distinguishes "held" from "done" and from an error. |

## Results

**ok**: met before this change. **fixed**: a gap fixed by this change.
**decided**: a gap closed by a product decision; see [Decisions](#decisions).
**by id**: import by id only. **n/a**: does not apply.

| Resource | C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 | C9 | C10 |
|---|---|---|---|---|---|---|---|---|---|---|
| Application | ok | fixed | ok | decided | n/a | fixed | ok | ok | ok | n/a |
| Application SAML settings | n/a | ok | ok | n/a | n/a | fixed | ok | ok | n/a | n/a |
| Application OIDC settings | n/a | ok | ok | n/a | fixed | fixed | ok | ok | n/a | n/a |
| Claim mapping | decided | fixed | n/a | fixed | n/a | fixed | ok | ok | ok | n/a |
| Application assignment | fixed | fixed | n/a | fixed | n/a | fixed | ok | ok | ok | n/a |
| Group | ok | ok | ok | decided | n/a | fixed | ok | ok | ok | n/a |
| Group membership rule | n/a | ok | ok | ok | n/a | fixed | ok | ok | n/a | n/a |
| Org unit | ok | ok | ok | ok | n/a | fixed | ok | ok | by id | n/a |
| Webhook endpoint | decided | fixed | ok | fixed | fixed | fixed | ok | ok | ok | decided |
| Product | decided | ok | ok | decided | n/a | fixed | ok | ok | ok | n/a |
| Target system | decided | fixed | ok | ok | fixed | fixed | ok | ok | ok | n/a |
| Person (data source) | n/a | ok | n/a | n/a | n/a | n/a | ok | ok | ok | n/a |
| Group (data source) | n/a | ok | n/a | n/a | n/a | n/a | ok | ok | ok | n/a |

### By resource

**Application.** `POST /applications`, `GET /applications/{id}`,
`PUT /applications/{id}`, `DELETE /applications/{id}`.

- C2 fixed: there was no read by id, only the list. `GET /applications/{id}` added.
- C3: `PUT` takes a partial body; fields left out are kept. `slug` cannot be changed.
- C4 decided: `DELETE` takes `{ confirm: <name> }`. A console session also
  needs a step-up. An API token needs `access.delete`, held by its account and
  named in its own scopes; an empty scope list does not count (`403 forbidden`).
  Refusals are audited as `application.deleted` with outcome `failure`.
- C9: `slug` is unique per tenant; `GET /applications` returns every application.

**Application SAML settings.** `PUT` and `GET /applications/{id}/saml`. An
upsert keyed by the application; removed only with the application.

**Application OIDC settings.** `PUT` and `GET /applications/{id}/oidc`.

- C3: a repeated `PUT` changes nothing and returns `clientSecret: null`.
  `rotateSecret: true` mints a new secret on every call that sends it.
- C5 fixed: `rotateSecret` is published `writeOnly`; `clientSecret` is
  `readOnly` with `x-syntra-returned-once`. `GET` never returns it.

**Claim mapping.** `POST /applications/{id}/claims`,
`GET /applications/{id}/claims/{claimId}`, `DELETE /applications/{id}/claims/{claimId}`.

- C2, C4 fixed: there was no read by id. Added, scoped to the application in
  the path. `DELETE` answers `204` whether or not the mapping existed; the read
  answers `404` after.
- C1 decided: a claim already mapped for the same protocol answers
  `409 claim-taken`, naming the claim and the application; it answered `500`.
- C3: no update. Every attribute forces a replacement.
- C9: `(protocol, claimName)` is unique per application; listed by
  `GET /applications/{id}/claims`.

**Application assignment.** `POST /applications/{id}/assignments`,
`GET /applications/{id}/assignments/{assignmentId}`,
`DELETE /applications/{id}/assignments/{assignmentId}`.

- C1 fixed: `POST` answered `{ ok: true }`. It now also returns the assignment,
  with `id`. Assigning the same subject again returns the existing one.
- C2, C4 fixed: read by id added; `404` after delete.

**Group.** `POST /groups`, `GET /groups/{id}`, `PATCH /groups/{id}`.

- C4 decided: there is no delete; destroy is `POST /groups/{id}/deactivate`.
  A deactivated group holds no name, so destroying and creating `Sales` again
  works. `POST /groups/{id}/reactivate` answers `409 name-taken`, naming the
  group, while another active group has the name.
- C9: `name` is unique among active groups (a partial unique index,
  migration `20261205020000_group_name_unique_active`). `GET /groups?q=<name>` searches; the provider
  pages through `groups` and keeps the exact match.
- C8: `ruleEvaluatedAt` changes on the hourly rule pass. It is `readOnly` and
  never in configuration, so it causes no diff.

**Group membership rule.** `PUT /groups/{id}/rule` with `{ rule }`; read from
`GET /groups/{id}` (`membershipRule`); removed with `{ rule: null }`. The rule
is stored as parsed; the provider compares it as JSON, not as text. A `PUT`
applies at once and is never held by the mass-removal check.

**Org unit.** `POST /org-units`, `GET /org-units/{id}`, `PATCH /org-units/{id}`,
`DELETE /org-units/{id}` (`409 org-unit-not-empty` while it holds users, child
units or people; `404` after).

- C9 by id: names are not unique, not even under one parent, and that stays.
  Import is by id only; there is no data source by name.

**Webhook endpoint.** `POST /webhooks`, `GET /webhooks/{id}`, `PUT /webhooks/{id}`,
`DELETE /webhooks/{id}`.

- C2 fixed: there was no read by id. Added; it never returns the secret.
- C4 fixed: `DELETE` answered `404` for a missing endpoint, but there was no
  read to see it. An id that is not a uuid now answers `400`; it answered `500`.
- C5 fixed: `secret` is `readOnly` with `x-syntra-returned-once` on create and
  on `POST /webhooks/{id}/secret`.
- C8: `pending`, `failing` and `lastFailureAt` change as deliveries are made.
  They are `readOnly` and never in configuration.
- C1 decided: a `name` another endpoint has answers `409 name-taken` on create
  and update; it answered `500`.
- C10 decided: create and update publish `202` (`HeldChange`), `409`
  (`change-approval-required`) and the `X-Syntra-Change-Reason` header. The
  `202` carries the change request id and a link the token can read; see
  [Following a held change](#following-a-held-change).

**Product.** `POST /automate/products` (answers `{ id }`),
`GET /automate/products/{id}`, `PUT /automate/products/{id}` (whole object, `204`).

- C1 decided: a `slug` another product that is not retired has answers
  `409 slug-taken`, naming the product; it answered `500`.
- C4 decided: there is no delete; destroy is `PUT` with `status: retired`. A
  retired product holds no slug, so destroying and creating `crm-licence`
  again works. Bringing a retired product back while another has the slug
  answers `409 slug-taken`.
- C7: every `PUT` replaces the grants, so a grant's `id` changes. The provider
  models grants as a set without ids.
- C9: `slug` is unique among products that are not retired (a partial unique
  index, migration `20261205030000_product_slug_unique_unretired`);
  `GET /automate/products` returns every product.

**Target system.** `POST /targets` (answers `{ id }`), `GET /targets/{id}`,
`PATCH /targets/{id}` (`204`), `DELETE /targets/{id}` (`409 target-not-empty`
unless `?confirm=true`; `404` after).

- C1 decided: a `name` another target has answers `409 name-taken` on create
  and on `PATCH`; it answered `500`.
- C2 fixed: `thresholds.maxContainerCreatesPerRun` was accepted and never read
  back. `GET` now returns it. `targets-read-fields.test.ts` fails if another
  setting goes missing.
- C3: `bindPassword` rotates the credential and records a readiness check each
  time it is sent. The provider sends it only when it changed.
- C5 fixed: `bindPassword` is published `writeOnly`.
- C8: `config` is read back with the connector's defaults filled in. The
  provider compares it as JSON and ignores keys the configuration leaves out.

**Held for approval (all routes).** Every route that can be held now publishes
`x-syntra-held-for-approval: true`, a `202` with `HeldChange`
(`{ status, changeRequestId, links: { self }, changeRequest }`, and a
`Location` header), a `409` for
`change-approval-required`, and the optional `X-Syntra-Change-Reason` header:
`POST /webhooks`, `PUT /webhooks/{id}`, `PATCH /roles/{id}`,
`POST /roles/{id}/assignments`, `POST /users/{id}/tokens`, `PUT /tenant` and
`PUT /change-control/policy`.

### Following a held change

When the tenant holds webhook endpoints for a second administrator, a create
or update by token answers:

1. `409 change-approval-required` without `X-Syntra-Change-Reason`. Nothing
   changed. The provider sends its `change_reason` setting as the header
   (URI-encoded) and retries once.
2. `202` with `{ status: "pending_approval", changeRequestId, links: { self } }`
   and `Location: /api/admin/change-requests/{id}`. Nothing changed yet.
3. The provider polls `GET /api/admin/change-requests/{id}` with the same
   token. Only the account that requested the change may read it; any other id
   answers `404`. `status` is `pending`, then `applied`, `rejected`,
   `withdrawn`, `expired` (72 hours after `requestedAt`) or `invalidated`.
4. On `applied`, `objectId` is the id of the endpoint created or changed. The
   provider stores it and reads `GET /webhooks/{id}`. The signing secret of a
   created endpoint goes to the approver, not to the token: the provider
   stores `secret` as null, and a change of `secret_version` rotates it.
5. On any other final status, the apply fails, naming the change request and
   its status.

A token cannot list held changes (`GET /change-control`) or approve, reject or
withdraw one: those routes refuse tokens (`403 token-not-accepted`), and an
approver must be a second person with a stepped-up session. The provider waits
at most its `approval_timeout` (default 10 minutes).

A request still pending then, or one the provider could not read while it
waited, is recorded in the resource's `change_request_id`, and the next apply,
refresh or destroy reads the same request before it sends anything:

- A held update fails the apply. Terraform keeps the state of a failed update.
- A held create ends the apply with a warning, with `id` null. Terraform
  discards the state of a failed create when it is null, and marks it tainted
  when it is not; the next plan of a tainted object is a replacement, planned
  as a new create. An error there loses the request id or sends a second
  request.
- While `change_request_id` is set the plan marks it, and a null `id`, as known
  after apply. The next apply polls again up to `approval_timeout` and fails
  while the request is pending.
- `applied`: the object is read by `objectId`. It is written again only when
  the configuration differs from it.
- Any other final status: a held create is removed from state by the next
  refresh, with a warning; a held update is sent again by the next apply.
- Destroy of a pending create fails and names the change request: a token
  cannot withdraw it.
- A recorded request that reads `404` (another account's token, or a tenant
  restored to a point before it) fails the refresh, apply or destroy and
  names it. The provider neither sends the write again nor drops it from
  state: `terraform state rm`, then an import by name, is the way out.

### Tests

- `apps/api/src/openapi/openapi.test.ts`, *what a Terraform provider needs*:
  every managed resource has create, read by id, update and delete, every read
  and create publishes `id` as `readOnly`, secrets are marked, exactly the
  holdable routes publish the `202`, and `GET /change-requests/{id}` is open to
  tokens while deciding is not. No database.
- `apps/api/src/privileged-changes.test.ts`: the held-change read, `expired`
  past the window, and `objectId` once applied. No database.
- `apps/api/src/routes/admin/targets-read-fields.test.ts`: every target setting
  the update accepts is read back. No database.
- `apps/api/src/routes/admin/terraform-readiness.test.ts`: the new reads, `404`
  after delete, the assignment id, and every read parsed `.strict()` against
  the published schema. Needs a database.
- `apps/api/src/routes/admin/terraform-decisions.test.ts`: group name and
  product slug reuse, the reactivate and un-retire `409`s, the `409`s for a
  taken target name, webhook name and claim, and following a held change by
  token. Needs a database.
- `apps/api/src/routes/admin/application-delete.test.ts`: deleting an
  application with a token, with and without `access.delete`. Needs a
  database.

## Decisions

The gaps the audit left for a product decision, as decided.

1. **Deleting an application with a token.** Allowed when the token's account
   holds `access.delete` and the token's own scopes name it; an empty scope
   list does not count. Console sessions are unchanged: `access.manage`, a
   step-up and the name typed back. Built-in roles that hold `access.manage`
   are given `access.delete` by migration `20261205010000_access_delete_backfill`.
2. **Groups.** Still deactivated, never deleted, but a deactivated group holds
   no name: the name is unique among active groups only. Reactivating a group
   whose name an active group now has answers `409 name-taken`.
3. **Products.** Still retired, never deleted, but a retired product holds no
   slug. Bringing one back while another product has the slug answers
   `409 slug-taken`.
4. **Org units.** Names stay non-unique. Import is by id only.
5. **A taken name.** Creating or renaming a target or webhook endpoint to a
   name in use answers `409 name-taken`; a product slug in use, `409 slug-taken`;
   a claim already mapped, `409 claim-taken`. Each names the field
   (`errors[].path`) and the value. Checked in each route or service; a unique
   violation that slips past a check (two requests at once) still answers `500`.
6. **Following a held change.** The `202` carries the change request id and a
   link; the requesting account may read it by id. See
   [Following a held change](#following-a-held-change).

## Provider mapping

Attribute names are the provider's, in `snake_case`; fields are the API's.
*Computed* attributes come from `readOnly` fields. *ForceNew* attributes
replace the resource when they change. Import ids are the resource id unless
stated.

### `syntra_application`

Create `POST /applications`; read `GET /applications/{id}`; update
`PUT /applications/{id}` (send changed fields); delete
`DELETE /applications/{id}` with `{ confirm: <name> }`; the token must name
`access.delete` in its scopes. Import by
id, or by `slug` through `GET /applications`. Token scopes: `access.read`,
`access.manage` and, to destroy, `access.delete`.

| Attribute | Field | Notes |
|---|---|---|
| `id` | `id` | Computed. |
| `name` | `name` | Required. |
| `slug` | `slug` | Required, ForceNew. |
| `description` | `description` | |
| `icon_url` | `iconUrl` | |
| `type` | `type` | `bookmark`, `saml` or `oidc`. Default `bookmark`. |
| `launch_url` | `launchUrl` | Required unless `type` is `saml`. |
| `category` | `category` | |
| `visibility` | `visibility` | `assigned` or `hidden`. |
| `status` | `status` | `active` or `inactive`; update only, so a create with `inactive` is followed by a `PUT`. |
| `catalog_key`, `created_at` | `catalogKey`, `createdAt` | Computed. `updatedAt` is not an attribute: every write changes it. |

Attribute `saml` (an object; `type = "saml"`): `PUT` / `GET /applications/{id}/saml`.
Attributes match the fields of `samlConfigRequest`: `sp_entity_id`
(`spEntityId`), `acs_urls`, `default_acs_url`, `name_id_format`,
`name_id_claim`, `sp_certificates`, `want_authn_requests_signed`,
`encrypt_assertions`, `sign_response`, `encryption_certificate`, `slo_url`,
`slo_binding`, `allow_idp_initiated`, `ws_fed_enabled`, `assertion_lifetime_ms`.
`acsBinding` has one value and is not an attribute. `PUT` takes the whole
object; the provider sends every field, with the API's defaults for those left
out. Removing the attribute replaces the application.

Attribute `oidc` (an object; `type = "oidc"`): `PUT` / `GET /applications/{id}/oidc`.
`client_id`, `redirect_uris`, `post_logout_redirect_uris`,
`backchannel_logout_uri`, `backchannel_logout_session_required`, `grant_types`,
`client_credentials_enabled`, `scopes`, `token_endpoint_auth_method`,
`access_token_ttl_seconds`, `refresh_token_ttl_seconds`. `requirePkce` and
`idTokenSignedResponseAlg` have one value each and are not attributes.
`client_secret` (`clientSecret`) is computed and sensitive: kept from the
`PUT` that returned it, never read back. `client_secret_version` (provider-only
number): when it changes the provider sends `rotateSecret: true` and stores the
new secret. Removing the attribute replaces the application.

Neither is a resource of its own: the API has no `DELETE` for
`/applications/{id}/saml` or `/oidc`, and the record goes only with the
application. Left out of the configuration, the settings are not read and not
changed, so an application configured in the console is not replaced. After an
import both are null, and the next apply writes the configured settings; a
client that exists already returns no secret, so `client_secret` stays null.

### `syntra_application_claim_mapping`

Create `POST /applications/{application_id}/claims`; read
`GET /applications/{application_id}/claims/{id}`; delete
`DELETE /applications/{application_id}/claims/{id}`. No update: every
attribute is ForceNew. Import `<application_id>/<id>`.

`application_id`, `protocol`, `claim_name` (`claimName`), `name_format`,
`source_kind`, `source_field`, `contract_strategy`, `literal_value`,
`release_scope`, `multi_valued`.

### `syntra_application_assignment`

Create `POST /applications/{application_id}/assignments` with
`{ type, id }`; read `GET /applications/{application_id}/assignments/{id}`;
delete `DELETE /applications/{application_id}/assignments/{id}`. Every
attribute is ForceNew. Import `<application_id>/<id>`.

| Attribute | Field |
|---|---|
| `application_id` | path |
| `subject_type` | `type` on create (`user`, `group`, `orgUnit`); `subjectType` on read |
| `subject_id` | `id` on create; `userId`, `groupId` or `orgUnitId` on read |
| `subject_name` | `name`, computed |

### `syntra_group`

Create `POST /groups`; read `GET /groups/{id}`; update `PATCH /groups/{id}`;
destroy `POST /groups/{id}/deactivate` with `{ reason }` (the name is free again). Import
by id or by `name`. Scopes: `directory.read`, `directory.write`.

`name`, `description`; computed `status`, `source_id` (`sourceId`; a group
with one is refused by `PATCH` with `409 source-owned`).

### `syntra_group_membership_rule`

Create and update `PUT /groups/{group_id}/rule` with `{ rule }`; read
`GET /groups/{group_id}` → `membershipRule` (null means gone); delete
`PUT /groups/{group_id}/rule` with `{ rule: null }`. Import by group id.

`group_id` (ForceNew), `rule` (JSON string, compared as JSON).

### `syntra_org_unit`

Create `POST /org-units`; read `GET /org-units/{id}`; update
`PATCH /org-units/{id}`; delete `DELETE /org-units/{id}` (`directory.delete`).
Import by id only.

`name`, `parent_id` (`parentId`; null is top level); computed `status`.

### `syntra_webhook_endpoint`

Create `POST /webhooks`; read `GET /webhooks/{id}`; update `PUT /webhooks/{id}`;
delete `DELETE /webhooks/{id}`. Import by id or by `name` through
`GET /webhooks`. Scope: `tenant.manage`.

`name`, `url`, `enabled`, `events`. `secret` is computed and sensitive, kept
from create (`secret`), never read back. `secret_version` (provider-only
number): when it changes the provider calls `POST /webhooks/{id}/secret` and
stores the new `secret`. `change_request_id` is computed: the held create or
update the resource is waiting on, null otherwise. `id` is null while a create
is held.

A `202` on create or update: poll `links.self` until it is final, as in
[Following a held change](#following-a-held-change); on `applied`, `objectId`
is the endpoint id. A `409` with type `change-approval-required`: the provider
sends its `change_reason` setting as `X-Syntra-Change-Reason` (URI-encoded) and
retries once. A `409 name-taken`: fail, naming the endpoint; it can be imported
by name. Scope for polling: none beyond the token itself.

### `syntra_product`

Create `POST /automate/products`; read `GET /automate/products/{id}`; update
`PUT /automate/products/{id}` with the whole object; destroy `PUT` with
`status: "retired"` (the slug is free again). Import by id or by `slug`. Scopes:
`automate.read`, `automate.manage`.

`name`, `slug`, `description`, `category`, `icon_url`, `request_instructions`,
`kind`, `audience_condition` (JSON string; null is nobody), `workflow_id`,
`form_schema` (JSON string; left out is sent as `[]`), `duration_mode`,
`default_duration_minutes`, `max_duration_minutes` (the day fields are
deprecated and not used), `owner_person_id`, `owner_group_id`, `status`
(`draft` or `active`).
`grants`, a set of objects: `resource_type`, `resource_id`, `target_system_id`,
`optional` (`grants[]`; grant ids are ignored).

Create answers `{ id }` and update `204`, so the provider reads the product
after each. A product whose status is `retired` reads as gone. Destroy sends
the stored object with `status: "retired"`; the API validates the whole object
again, so a product whose grants are no longer valid cannot be retired until
they are fixed. `workflow_id` is given: a workflow has no read by id and no
delete, so it is not a resource.

### `syntra_target_system`

Create `POST /targets`, then `PATCH /targets/{id}` for the settings create does
not take (`ladder`, `thresholds`, `maintenance_window`, `pre_hire_days`,
`max_attempts`, `mirror_org_units`, `org_unit_root_dn`, `sync_password`); read
`GET /targets/{id}`; update `PATCH /targets/{id}`; delete
`DELETE /targets/{id}?confirm=true`. Import by id or by `name` through
`GET /targets`. Scopes: `provision.read`, `provision.manage`.

| Attribute | Written as | Read as |
|---|---|---|
| `name`, `type` (ForceNew), `enabled`, `schedule`, `auto_apply`, `auto_confirm_renames`, `enforcement_mode`, `paired_directory_source_id`, `pre_hire_days`, `max_attempts`, `mirror_org_units`, `org_unit_root_dn`, `sync_password` | same name | same name |
| `config` | `config` (JSON string, replaced whole) | `config`, defaults filled in; state keeps the configuration as written while the read still has every member of it |
| `bind_password` | `bindPassword`, sensitive, write-only; sent on create and when changed | never |
| `entitlement_revocation_delay_days`, `disable_grace_days`, `archive_after_days`, `delete_after_days`, `reenable_without_confirmation_days`, `rename_enabled` | `ladder.<field>` | the same field at top level |
| `create_account_threshold_percent`, `disable_account_threshold_percent`, `archive_account_threshold_percent`, `delete_account_threshold_percent`, `revoke_entitlement_threshold_percent`, `deactivate_syntra_user_threshold_percent`, `per_entitlement_threshold_percent`, `person_population_drop_percent`, `max_container_creates_per_run` | `thresholds.<field>` | the same field at top level |
| `maintenance_window = { enabled, days, start_minute, duration_minutes }` | `maintenanceWindow.*` | `maintenanceWindowEnabled`, `maintenanceWindowDays`, `maintenanceWindowStartMinute`, `maintenanceWindowDurationMinutes` |
| `force_destroy` | provider only | never |

The ladder and threshold settings are attributes of the resource, flat, as the
read returns them. Those and `pre_hire_days`, `max_attempts`,
`mirror_org_units`, `sync_password` and `rename_enabled` are optional and
computed: left out, the API's value is kept. `archive_after_days` and
`delete_after_days` are null in the API for never; the provider reads and
writes that as `-1`, because the API's default for `deleteAfterDays` is 30 on
a target that can delete and a left-out attribute must not change it.

Each `PATCH` carries only what differs from state, so a new `bind_password` is
the only thing that rotates the credential. The API cannot remove a
maintenance window: a removed `maintenance_window` is sent with
`enabled: false` and reads as none.

`DELETE /targets/{id}` without `confirm=true` always answers
`409 target-not-empty` with `counts`. The provider sends it first, then
`?confirm=true` when every count is 0 or `force_destroy` is true; otherwise
the destroy fails with the counts.

Not attributes: `last_run_at`, `consecutive_skipped_runs`,
`external_writes_paused_at` and the other run and write-stop fields, which
change without a write, and `places_accounts_in_containers`.

### Data source `syntra_person`

By `id`: `GET /persons/{id}`. By `business_email` or `external_id`:
`GET /persons?q=<value>`, paged (rows in `persons`), keeping the one exact match; none or more
than one is an error. Scope: `identity.read`. `personalEmail` is returned only
with `identity.sensitive.read`.

### Data source `syntra_group`

By `id`: `GET /groups/{id}`. By `name`: `GET /groups?q=<name>`, paged (rows in
`groups`), keeping the exact match. Scope: `directory.read`.
