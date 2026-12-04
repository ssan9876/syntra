# Administration API: Terraform readiness

An audit of the administration API against what a Terraform or OpenTofu
provider needs, the fixes made in Syntra, what is still open, and the mapping
the provider (a separate Go repository) is written from.

All routes below are under `/api/admin` and are described in
`apps/api/openapi.json` (served at `/api/openapi.json`). The provider
authenticates with an API token (`Authorization: Bearer syntra_pat_…`); the
token's scopes must include the permission each route lists. The provider needs
contract version 1.1.0 or later (`info.version` in the document).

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
**open**: a gap left open; see [Open](#open). **n/a**: does not apply.

| Resource | C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 | C9 | C10 |
|---|---|---|---|---|---|---|---|---|---|---|
| Application | ok | fixed | ok | open | n/a | fixed | ok | ok | ok | n/a |
| Application SAML settings | n/a | ok | ok | n/a | n/a | fixed | ok | ok | n/a | n/a |
| Application OIDC settings | n/a | ok | ok | n/a | fixed | fixed | ok | ok | n/a | n/a |
| Claim mapping | ok | fixed | n/a | fixed | n/a | fixed | ok | ok | ok | n/a |
| Application assignment | fixed | fixed | n/a | fixed | n/a | fixed | ok | ok | ok | n/a |
| Group | ok | ok | ok | open | n/a | fixed | ok | ok | ok | n/a |
| Group membership rule | n/a | ok | ok | ok | n/a | fixed | ok | ok | n/a | n/a |
| Org unit | ok | ok | ok | ok | n/a | fixed | ok | ok | open | n/a |
| Webhook endpoint | ok | fixed | ok | fixed | fixed | fixed | ok | ok | ok | fixed |
| Product | ok | ok | ok | open | n/a | fixed | ok | ok | ok | n/a |
| Target system | ok | fixed | ok | ok | fixed | fixed | ok | ok | ok | n/a |
| Person (data source) | n/a | ok | n/a | n/a | n/a | n/a | ok | ok | ok | n/a |
| Group (data source) | n/a | ok | n/a | n/a | n/a | n/a | ok | ok | ok | n/a |

### By resource

**Application.** `POST /applications`, `GET /applications/{id}`,
`PUT /applications/{id}`, `DELETE /applications/{id}`.

- C2 fixed: there was no read by id, only the list. `GET /applications/{id}` added.
- C3: `PUT` takes a partial body; fields left out are kept. `slug` cannot be changed.
- C4 open: `DELETE` refuses API tokens (`403 token-not-accepted`) and needs a
  stepped-up console session and `confirm` set to the name.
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

- C4 open: there is no delete. `POST /groups/{id}/deactivate` is the only way
  out, and the group keeps its name.
- C9: `name` is unique per tenant. `GET /groups?q=<name>` searches; the provider
  pages through and keeps the exact match.
- C8: `ruleEvaluatedAt` changes on the hourly rule pass. It is `readOnly` and
  never in configuration, so it causes no diff.

**Group membership rule.** `PUT /groups/{id}/rule` with `{ rule }`; read from
`GET /groups/{id}` (`membershipRule`); removed with `{ rule: null }`. The rule
is stored as parsed; the provider compares it as JSON, not as text. A `PUT`
applies at once and is never held by the mass-removal check.

**Org unit.** `POST /org-units`, `GET /org-units/{id}`, `PATCH /org-units/{id}`,
`DELETE /org-units/{id}` (`409 org-unit-not-empty` while it holds users, child
units or people; `404` after).

- C9 open: names are not unique, not even under one parent.

**Webhook endpoint.** `POST /webhooks`, `GET /webhooks/{id}`, `PUT /webhooks/{id}`,
`DELETE /webhooks/{id}`.

- C2 fixed: there was no read by id. Added; it never returns the secret.
- C4 fixed: `DELETE` answered `404` for a missing endpoint, but there was no
  read to see it. An id that is not a uuid now answers `400`; it answered `500`.
- C5 fixed: `secret` is `readOnly` with `x-syntra-returned-once` on create and
  on `POST /webhooks/{id}/secret`.
- C8: `pending`, `failing` and `lastFailureAt` change as deliveries are made.
  They are `readOnly` and never in configuration.
- C10 fixed: create and update publish `202` (`HeldChange`), `409`
  (`change-approval-required`) and the `X-Syntra-Change-Reason` header.

**Product.** `POST /automate/products` (answers `{ id }`),
`GET /automate/products/{id}`, `PUT /automate/products/{id}` (whole object, `204`).

- C4 open: there is no delete. `status: retired` hides it, and the slug stays taken.
- C7: every `PUT` replaces the grants, so a grant's `id` changes. The provider
  models grants as a set without ids.
- C9: `slug` is unique per tenant; `GET /automate/products` returns every product.

**Target system.** `POST /targets` (answers `{ id }`), `GET /targets/{id}`,
`PATCH /targets/{id}` (`204`), `DELETE /targets/{id}` (`409 target-not-empty`
unless `?confirm=true`; `404` after).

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
(`{ status: "pending_approval", changeRequest }`), a `409` for
`change-approval-required`, and the optional `X-Syntra-Change-Reason` header:
`POST /webhooks`, `PUT /webhooks/{id}`, `PATCH /roles/{id}`,
`POST /roles/{id}/assignments`, `POST /users/{id}/tokens`, `PUT /tenant` and
`PUT /change-control/policy`.

### Tests

- `apps/api/src/openapi/openapi.test.ts`, *what a Terraform provider needs*:
  every managed resource has create, read by id, update and delete (or is
  listed as open), every read and create publishes `id` as `readOnly`, secrets
  are marked, and exactly the holdable routes publish the `202`. No database.
- `apps/api/src/routes/admin/targets-read-fields.test.ts`: every target setting
  the update accepts is read back. No database.
- `apps/api/src/routes/admin/terraform-readiness.test.ts`: the new reads, `404`
  after delete, the assignment id, and every read parsed `.strict()` against
  the published schema. Needs a database.

## Open

Each needs a product decision.

1. **Deleting an application with a token.** `DELETE /applications/{id}` is
   refused to API tokens and needs a stepped-up session. Options: a token scope
   that allows it, or a provider that sets `status: inactive` on destroy and
   leaves the slug taken.
2. **Deleting a group.** Groups are deactivated, never deleted, and an inactive
   group keeps its name, so destroying and re-creating `sales` answers
   `409 conflict`. Options: delete an empty, unassigned group; or free the name
   on deactivation. Until then the provider deactivates on destroy.
3. **Deleting a product.** Same shape: `status: retired` keeps the slug.
   Options: delete a product no request references; or free the slug on
   retirement. Until then the provider retires on destroy.
4. **Org unit names are not unique.** Import and a data source by name cannot
   tell two `Finance` units apart. Options: unique per parent, or lookup by
   path. Until then import is by id only.
5. **A taken name answers `500`.** Creating a target, webhook endpoint or
   product with a name or slug already in use, or a second claim mapping for
   the same claim, hits the unique index and answers `500`
   (`plugins/problem-json.ts` maps P2002 to `500`). Applications and
   groups answer `409`. Options: a `409 conflict` for every unique violation,
   or a check per route.
6. **Following a held change.** A held create answers `202` with no object id,
   and `GET /change-control` refuses tokens, so the provider cannot wait for
   approval. Until then it fails the apply and names the change request; the
   next apply after approval finds the object by name and imports it.

## Provider mapping

Attribute names are the provider's, in `snake_case`; fields are the API's.
*Computed* attributes come from `readOnly` fields. *ForceNew* attributes
replace the resource when they change. Import ids are the resource id unless
stated.

### `syntra_application`

Create `POST /applications`; read `GET /applications/{id}`; update
`PUT /applications/{id}` (send changed fields); delete
`DELETE /applications/{id}` with `{ confirm: <name> }` (open item 1). Import by
id, or by `slug` through `GET /applications`. Token scopes: `access.read`,
`access.manage`.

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
| `catalog_key`, `created_at`, `updated_at` | `catalogKey`, `createdAt`, `updatedAt` | Computed. |

Block `saml` (at most one; `type = "saml"`): `PUT` / `GET /applications/{id}/saml`.
Attributes match the fields of `samlConfigRequest`: `sp_entity_id`
(`spEntityId`), `acs_urls`, `default_acs_url`, `name_id_format`,
`name_id_claim`, `sp_certificates`, `want_authn_requests_signed`,
`encrypt_assertions`, `sign_response`, `encryption_certificate`, `slo_url`,
`slo_binding`, `allow_idp_initiated`, `ws_fed_enabled`, `assertion_lifetime_ms`.
`PUT` takes the whole block. Removing the block replaces the application.

Block `oidc` (at most one; `type = "oidc"`): `PUT` / `GET /applications/{id}/oidc`.
`client_id`, `redirect_uris`, `post_logout_redirect_uris`,
`backchannel_logout_uri`, `backchannel_logout_session_required`, `grant_types`,
`client_credentials_enabled`, `scopes`, `token_endpoint_auth_method`,
`access_token_ttl_seconds`, `refresh_token_ttl_seconds`. `client_secret`
(`clientSecret`) is computed and sensitive: kept from the first `PUT`, never
read back. `client_secret_version` (provider-only number): when it changes the
provider sends `rotateSecret: true` and stores the new secret. Removing the
block replaces the application.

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
destroy `POST /groups/{id}/deactivate` with `{ reason }` (open item 2). Import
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
Import by id (open item 4).

`name`, `parent_id` (`parentId`; null is top level); computed `status`.

### `syntra_webhook_endpoint`

Create `POST /webhooks`; read `GET /webhooks/{id}`; update `PUT /webhooks/{id}`;
delete `DELETE /webhooks/{id}`. Import by id or by `name` through
`GET /webhooks`. Scope: `tenant.manage`.

`name`, `url`, `enabled`, `events`. `secret` is computed and sensitive, kept
from create (`secret`), never read back. `secret_version` (provider-only
number): when it changes the provider calls `POST /webhooks/{id}/secret` and
stores the new `secret`.

A `202` on create or update: fail the apply with
`Held for approval: change request <changeRequest.id>`. A `409` with type
`change-approval-required`: the provider sends its `change_reason` setting as
`X-Syntra-Change-Reason` (URI-encoded) and retries once.

### `syntra_product`

Create `POST /automate/products`; read `GET /automate/products/{id}`; update
`PUT /automate/products/{id}` with the whole object; destroy `PUT` with
`status: "retired"` (open item 3). Import by id or by `slug`. Scopes:
`automate.read`, `automate.manage`.

`name`, `slug`, `description`, `category`, `icon_url`, `request_instructions`,
`kind`, `audience_condition` (JSON string; null is nobody), `workflow_id`,
`form_schema` (JSON string), `duration_mode`, `default_duration_days`,
`max_duration_days`, `owner_person_id`, `owner_group_id`, `status`.
`grant` blocks, a set: `resource_type`, `resource_id`, `target_system_id`,
`optional` (`grants[]`; grant ids are ignored).

### `syntra_target_system`

Create `POST /targets`, then `PATCH /targets/{id}` for the settings create does
not take (`ladder`, `thresholds`, `maintenance_window`, `pre_hire_days`,
`max_attempts`, `mirror_org_units`, `org_unit_root_dn`, `sync_password`); read
`GET /targets/{id}`; update `PATCH /targets/{id}`; delete
`DELETE /targets/{id}?confirm=true`. Import by id or by `name` through
`GET /targets`. Scopes: `provision.read`, `provision.manage`.

| Attribute | Written as | Read as |
|---|---|---|
| `name`, `type`, `enabled`, `schedule`, `auto_apply`, `auto_confirm_renames`, `enforcement_mode`, `paired_directory_source_id`, `pre_hire_days`, `max_attempts`, `mirror_org_units`, `org_unit_root_dn`, `sync_password` | same name | same name |
| `config` | `config` (JSON string, replaced whole) | `config`, defaults filled in |
| `bind_password` | `bindPassword`, sensitive, write-only; sent on create and when changed | never |
| `ladder { … }` | `ladder.<field>` | the same field at top level |
| `thresholds { … }` | `thresholds.<field>` | the same field at top level |
| `maintenance_window { enabled, days, start_minute, duration_minutes }` | `maintenanceWindow.*` | `maintenanceWindowEnabled`, `maintenanceWindowDays`, `maintenanceWindowStartMinute`, `maintenanceWindowDurationMinutes` |
| computed: `last_run_at`, `consecutive_skipped_runs`, `external_writes_paused_at`, `places_accounts_in_containers` | | same names |

### Data source `syntra_person`

By `id`: `GET /persons/{id}`. By `business_email` or `external_id`:
`GET /persons?q=<value>`, paged, keeping the one exact match; none or more
than one is an error. Scope: `identity.read`. `personalEmail` is returned only
with `identity.sensitive.read`.

### Data source `syntra_group`

By `id`: `GET /groups/{id}`. By `name`: `GET /groups?q=<name>`, paged, keeping
the exact match. Scope: `directory.read`.
