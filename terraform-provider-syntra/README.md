# Terraform provider for Syntra

Manages one Syntra tenant through its administration API. Works with Terraform and OpenTofu.

Status: first version. It is tested against a fake of the API over the plugin
protocol. With Terraform 1.17 it has created, updated, imported and destroyed
every resource type against Syntra 1.26.0. Not exercised there: a write held
by Change control, and the `syntra_person` data source.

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

Data sources: `syntra_group` (by `id` or `name`, `directory.read`) and
`syntra_person` (by `id`, `business_email` or `external_id`, `identity.read`).

## Behaviour to know

- **Groups are deactivated, not deleted.** Destroying `syntra_group`
  deactivates it. The name is free again.
- **Applications.** Changing `slug` replaces the application. Removing
  `icon_url` or `launch_url` replaces it: the API cannot clear them.
- **Webhook secret.** `secret` is stored in state from the create. It is null
  after an import. Change `secret_version` to rotate it.
- **Held changes.** When the tenant holds webhook endpoints for a second
  administrator, the apply waits up to `approval_timeout`. On approval the
  endpoint is recorded without its secret, which went to the approver. If the
  wait times out, the apply fails with the change request's address; after it
  is approved, import the endpoint by name.

## Not in this version

- SAML and OpenID Connect settings of an application.
- `syntra_product` and `syntra_target_system`.

The mapping they will follow is in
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
