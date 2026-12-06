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

Data sources: `syntra_group` (by `id` or `name`, `directory.read`) and
`syntra_person` (by `id`, `business_email` or `external_id`, `identity.read`).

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
- **A held change that outlasts `approval_timeout`** is kept in
  `change_request_id` and followed by the next apply. No second request is
  sent.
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
    with a warning and the next apply sends a new request; a held update is
    sent again by the next apply.
  - Destroy of a create that is pending is refused: a token cannot withdraw a
    change request. Withdraw it in the console, then destroy again.
  - Use the same account's token: only the account that requested a change
    may read it.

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
