# Terraform provider for Syntra

Manages one Syntra tenant through its administration API. Works with Terraform and OpenTofu.

Status: second version. It is tested against a fake of the API over the plugin
protocol. With Terraform 1.17 the first version created, updated, imported and
destroyed its resource types against Syntra 1.26.0. Not exercised against a
running Syntra or a Terraform binary: `syntra_product`,
`syntra_target_system`, the `saml` and `oidc` settings of an application, a
write held by Change control, and the `syntra_person` data source.

It is not on the Terraform Registry: the registry needs a repository of its
own named `terraform-provider-syntra`. Use a local build, below.

Needs Syntra 1.26.0 or later.

## Use

```hcl
provider "syntra" {
  endpoint = "https://acme.syntra.example" # or SYNTRA_ENDPOINT
  token    = var.syntra_token              # or SYNTRA_TOKEN
}
```

| Setting | Meaning |
|---|---|
| `endpoint` | The tenant's address. |
| `token` | An API token (`syntra_pat_…`). Its scopes must name the permissions below. |
| `change_reason` | The reason sent when Change control holds a write. |
| `approval_timeout` | How long an apply waits for a held change. Default `10m`. |

See [`examples/main.tf`](examples/main.tf).

## Resources

| Resource | Import id | Token scopes |
|---|---|---|
| `syntra_group` | id or name | `directory.read`, `directory.write` |
| `syntra_group_membership_rule` | group id | `directory.read`, `directory.write` |
| `syntra_org_unit` | id | `directory.read`, `directory.write`, `directory.delete` to destroy |
| `syntra_application` | id or slug | `access.read`, `access.manage`, `access.delete` to destroy |
| `syntra_application_assignment` | `<application_id>/<id>` | `access.read`, `access.manage` |
| `syntra_application_claim_mapping` | `<application_id>/<id>` | `access.read`, `access.manage` |
| `syntra_webhook_endpoint` | id or name | `tenant.manage` |
| `syntra_product` | id or slug | `automate.read`, `automate.manage` |
| `syntra_target_system` | id or name | `provision.read`, `provision.manage` |

Import with `terraform import <resource address> <import id>`, for example
`terraform import syntra_product.crm_licence crm-licence` or
`terraform import syntra_application_assignment.crm_sales <application_id>/<id>`.

| Data source | Looked up by | Token scope |
|---|---|---|
| `syntra_group` | `id` or `name` (an active group) | `directory.read` |
| `syntra_person` | `id`, `business_email` or `external_id` | `identity.read` |

## Arguments

Computed attributes are read-only. Defaults are the API's.

### `syntra_group`

- Required: `name` (unique among active groups).
- Optional: `description`.
- Computed: `id`, `status`, `source_id` (a group a source owns cannot be changed here).

### `syntra_group_membership_rule`

- Required: `group_id`, `rule` (JSON, such as `jsonencode({ all = [...] })`; compared as JSON).
- Computed: `id` (the group id).

### `syntra_org_unit`

- Required: `name`.
- Optional: `parent_id` (left out: top level).
- Computed: `id`, `status`.

### `syntra_application`

- Required: `name`, `slug` (changing it replaces the application).
- Optional: `description`, `icon_url`, `type` (`bookmark`, `saml` or `oidc`;
  default `bookmark`), `launch_url` (required unless `type` is `saml`),
  `category`, `visibility` (`assigned` or `hidden`; default `assigned`),
  `status` (`active` or `inactive`; default `active`), `saml`, `oidc`.
- Computed: `id`, `catalog_key`, `created_at`.
- `saml` (for `type = "saml"`):
  - Required: `sp_entity_id` (unique in the tenant), `acs_urls`.
  - Optional: `default_acs_url` (one of `acs_urls`), `name_id_format`,
    `name_id_claim`, `sp_certificates` (PEM), `want_authn_requests_signed`
    (default `true`; needs `sp_certificates`), `encrypt_assertions` (needs
    `encryption_certificate`), `sign_response`, `encryption_certificate`,
    `slo_url`, `slo_binding` (`HTTP-POST` or `HTTP-Redirect`),
    `allow_idp_initiated`, `ws_fed_enabled`, `assertion_lifetime_ms`
    (`60000` to `3600000`; default `300000`).
- `oidc` (for `type = "oidc"`):
  - Required: `client_id`.
  - Optional: `redirect_uris`, `post_logout_redirect_uris`,
    `backchannel_logout_uri`, `backchannel_logout_session_required`,
    `grant_types` (`authorization_code`, `refresh_token`; default both),
    `client_credentials_enabled`, `scopes` (default `openid`, `profile`,
    `email`), `token_endpoint_auth_method` (`client_secret_basic`,
    `client_secret_post` or `none`), `access_token_ttl_seconds` (default
    `3600`), `refresh_token_ttl_seconds` (`0` issues none; default `1209600`),
    `client_secret_version`.
  - Computed, sensitive: `client_secret`.

### `syntra_application_assignment`

Every argument replaces the assignment when it changes.

- Required: `application_id`, `subject_type` (`user`, `group` or `orgUnit`), `subject_id`.
- Computed: `id`, `subject_name`.

### `syntra_application_claim_mapping`

Every argument replaces the mapping when it changes.

- Required: `application_id`, `protocol` (`saml` or `oidc`), `claim_name`
  (unique per protocol in the application), `source_kind` (`user`, `person`,
  `contract`, `attribute`, `groups` or `literal`).
- Optional: `source_field`, `literal_value`, `name_format`,
  `contract_strategy` (`primary` or `lowestSequence`), `release_scope`,
  `multi_valued`.
- Computed: `id`.

### `syntra_webhook_endpoint`

- Required: `name` (unique in the tenant), `url`.
- Optional: `enabled` (default `true`), `events` (empty delivers every
  event), `secret_version`.
- Computed: `id` (null while a held create waits), `change_request_id`.
- Computed, sensitive: `secret`.

### `syntra_product`

- Required: `name`, `slug` (unique among products that are not retired),
  `kind` (`targetEntitlement`, `application` or `localGroup`), `workflow_id`,
  `duration_mode` (`permanent`, `fixed` or `requesterChoice`), `grants`.
- Optional: `description`, `category`, `icon_url`, `request_instructions`,
  `audience_condition` (JSON; left out, nobody may request it),
  `form_schema` (JSON list), `default_duration_minutes` and
  `max_duration_minutes` (at least `60`), `owner_person_id`,
  `owner_group_id`, `status` (`draft` or `active`; default `draft`).
- `grants`, a set of at least one:
  - Required: `resource_type` (`entitlement`, `application` or `group`,
    matching `kind`), `resource_id`.
  - Optional: `target_system_id` (entitlements only), `optional` (default `false`).
- Computed: `id`.

### `syntra_target_system`

- Required: `name` (unique in the tenant), `type` (`activeDirectory`,
  `scim2`, `httpJson`, `entraId` or `remote`; changing it replaces the
  target), `config` (JSON), `bind_password` (sensitive).
- Optional: `paired_directory_source_id`, `schedule` (cron; left out, runs
  start by hand), `auto_apply`, `auto_confirm_renames`, `enabled` (default
  `true`), `enforcement_mode` (`additive` or `authoritative`; default
  `additive`), `org_unit_root_dn`, `maintenance_window` (`enabled`, `days`
  `0`–`6`, `start_minute` `0`–`1439`, `duration_minutes` `1`–`1440`, all
  required), `force_destroy` (provider only).
- Optional, the API's value kept when left out: `mirror_org_units`,
  `sync_password`, `rename_enabled`, `pre_hire_days` (`0`–`365`),
  `max_attempts` (`1`–`10`), `entitlement_revocation_delay_days`,
  `disable_grace_days`, `reenable_without_confirmation_days` (`0`–`3650`),
  `archive_after_days`, `delete_after_days` (`0`–`3650`, `-1` for never),
  `create_account_threshold_percent`, `disable_account_threshold_percent`,
  `archive_account_threshold_percent`, `delete_account_threshold_percent`,
  `revoke_entitlement_threshold_percent`,
  `deactivate_syntra_user_threshold_percent`,
  `per_entitlement_threshold_percent`, `person_population_drop_percent`
  (`0`–`100`), `max_container_creates_per_run` (`0`–`1000`).
- Computed: `id`.

### Data source `syntra_group`

- Set exactly one of: `id`, `name`.
- Computed: `id`, `name`, `description`, `status`, `source_id`.

### Data source `syntra_person`

- Set exactly one of: `id`, `business_email`, `external_id`. None or more than one
  match is an error.
- Computed: `id`, `business_email`, `external_id`, `given_name`,
  `family_name`, `status`.

## Behaviour to know

- **Groups are deactivated, not deleted.** Destroying `syntra_group`
  deactivates it. The name is free again.
- **Applications.** Changing `slug` replaces the application. Removing
  `icon_url` or `launch_url` replaces it: the API cannot clear them.
- **SAML and OpenID Connect settings** are the `saml` and `oidc` attributes of
  `syntra_application`, for `type = "saml"` and `type = "oidc"`. They are
  written whole. Left out, the settings are not read or changed. Removing a
  set attribute replaces the application: the API removes the settings only
  with the application. After an import both are null; the next apply writes
  the configured settings.
- **OpenID Connect client secret.** `oidc.client_secret` is stored in state
  from the write that made the client. It is null when the client existed
  before Terraform managed it. Change `oidc.client_secret_version` to rotate
  it.
- **Webhook secret.** `secret` is stored in state from the create. It is null
  after an import. Change `secret_version` to rotate it.
- **Products are retired, not deleted.** Destroying `syntra_product` sets its
  status to `retired`. The slug is free again. `audience_condition` left out
  means nobody may request the product. Durations are in minutes.
- **Target systems.**
  - `config` is JSON and each update replaces it whole. The API fills in the
    connector's defaults; settings the configuration leaves out are not
    compared.
  - `bind_password` is never read back. It is sent on create and when it
    changes. After an import the next apply sends it.
  - The day counts, thresholds, `pre_hire_days`, `max_attempts`,
    `mirror_org_units`, `sync_password` and `rename_enabled` keep the API's
    value when left out. `archive_after_days` and `delete_after_days` take
    `-1` for never.
  - Removing `maintenance_window` turns the window off.
  - Changing `type` replaces the target.
  - Destroy is refused while Syntra has accounts, rules or entitlements for
    the target. Set `force_destroy = true`, apply, then destroy: Syntra's
    records are removed and the accounts are not changed.
- **Held changes.** When the tenant holds webhook endpoints for a second
  administrator, the apply waits up to `approval_timeout`. On approval the
  endpoint is recorded without its secret, which went to the approver.
- **A held change that outlasts `approval_timeout`**, or whose change request
  could not be read while the apply waited, is kept in `change_request_id`
  and followed by the next apply. No second request is sent.
  - Create: the apply ends with a warning and exit code 0, and the endpoint
    is in state with a null `id`. Terraform keeps nothing of a failed create,
    or marks what it keeps for replacement.
  - Update: the apply fails. State keeps the endpoint as it was.
  - The next plan shows `id` or `change_request_id` as known after apply.
    The next apply waits again, up to `approval_timeout`, and fails while the
    request is pending. `terraform refresh` also picks up a decision.
  - Approved: the endpoint is read into state. Nothing is sent again unless
    the configuration changed since.
  - Rejected, withdrawn, expired or invalidated: a held create leaves state
    with a warning at the next refresh, and that apply sends a new request; a
    held update is sent again by the next apply. With `-refresh=false` a held
    create that was not applied fails the apply; run a normal apply.
  - Destroy of a create that is pending is refused: a token cannot withdraw a
    change request. Withdraw it in the console, then destroy again.
  - Use the same account's token: only the account that requested a change
    may read it. A change request that reads as not found (another account's
    token, or a tenant restored to before it) fails every refresh, apply and
    destroy of the endpoint. Run `terraform state rm` on it, then import the
    endpoint by name if it exists.

## Not in this version

- `syntra_application_saml` and `syntra_application_oidc` as resources of
  their own. The API has no delete for either; see the `saml` and `oidc`
  attributes above.
- Approval workflows. `syntra_product.workflow_id` takes the id of one made in
  the console: the API has no read by id and no delete for a workflow.

The mapping is in
[`docs/api-terraform-readiness.md`](../docs/api-terraform-readiness.md).

## Build and test

```sh
go build ./...
go test ./...
```

## Run a local build

1. Build the provider into a folder: `go build -o ~/syntra-tf/bin/ .`
2. Write `~/syntra-tf/dev.tfrc`:

   ```hcl
   provider_installation {
     dev_overrides {
       "ssan9876/syntra" = "/home/you/syntra-tf/bin"
     }
     direct {}
   }
   ```

3. Set `TF_CLI_CONFIG_FILE` to that file, and `SYNTRA_ENDPOINT` and
   `SYNTRA_TOKEN` to the tenant.
4. Run `terraform plan`. `terraform init` is not needed with an override.

## Licence

Apache 2.0, as the rest of this repository.
