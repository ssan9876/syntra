terraform {
  required_providers {
    syntra = {
      source = "ssan9876/syntra"
    }
  }
}

# endpoint and token also come from SYNTRA_ENDPOINT and SYNTRA_TOKEN.
provider "syntra" {
  endpoint      = "https://acme.syntra.example"
  change_reason = "Managed by Terraform"
}

resource "syntra_org_unit" "europe" {
  name = "Europe"
}

resource "syntra_org_unit" "netherlands" {
  name      = "Netherlands"
  parent_id = syntra_org_unit.europe.id
}

resource "syntra_group" "sales" {
  name        = "Sales"
  description = "Everyone in the sales department"
}

resource "syntra_group_membership_rule" "sales" {
  group_id = syntra_group.sales.id
  rule = jsonencode({
    all = [{ field = "contract.department", op = "equals", value = "Sales" }]
  })
}

resource "syntra_application" "crm" {
  name       = "CRM"
  slug       = "crm"
  launch_url = "https://crm.example.com"
  category   = "Sales"
}

resource "syntra_application_assignment" "crm_sales" {
  application_id = syntra_application.crm.id
  subject_type   = "group"
  subject_id     = syntra_group.sales.id
}

resource "syntra_webhook_endpoint" "siem" {
  name   = "siem"
  url    = "https://siem.example.com/syntra"
  events = ["approvals", "fulfilment"]

  # Change this number to rotate the signing secret.
  secret_version = 1
}

data "syntra_person" "owner" {
  business_email = "anna@acme.example"
}

output "webhook_secret" {
  value     = syntra_webhook_endpoint.siem.secret
  sensitive = true
}

# While Change control holds the endpoint past approval_timeout, this is the
# request the next apply follows.
output "webhook_change_request" {
  value = syntra_webhook_endpoint.siem.change_request_id
}

# The service provider's signing certificate, as PEM.
variable "wiki_sp_certificate" {
  type = string
}

resource "syntra_application" "wiki" {
  name = "Wiki"
  slug = "wiki"
  type = "saml"

  saml = {
    sp_entity_id    = "https://wiki.example.com/saml/metadata"
    acs_urls        = ["https://wiki.example.com/saml/acs"]
    sp_certificates = [var.wiki_sp_certificate]
  }
}

resource "syntra_application" "tickets" {
  name       = "Tickets"
  slug       = "tickets"
  type       = "oidc"
  launch_url = "https://tickets.example.com"

  oidc = {
    client_id     = "tickets"
    redirect_uris = ["https://tickets.example.com/oauth/callback"]

    # Change this number to rotate the client secret.
    client_secret_version = 1
  }
}

output "tickets_client_secret" {
  value     = syntra_application.tickets.oidc.client_secret
  sensitive = true
}

variable "ad_bind_password" {
  type      = string
  sensitive = true
}

resource "syntra_target_system" "ad" {
  name          = "Active Directory"
  type          = "activeDirectory"
  bind_password = var.ad_bind_password
  schedule      = "0 2 * * *"

  # Settings left out take the connector's defaults.
  config = jsonencode({
    url                   = "ldaps://dc01.acme.example"
    tlsMode               = "ldaps"
    bindDn                = "CN=syntra,OU=Service,DC=acme,DC=example"
    baseDn                = "OU=People,DC=acme,DC=example"
    entitlementSearchBase = "OU=Groups,DC=acme,DC=example"
    archiveContainer      = "OU=Archive,DC=acme,DC=example"
  })

  disable_grace_days = 7
  delete_after_days  = -1 # never

  maintenance_window = {
    enabled          = true
    days             = [1, 2, 3, 4, 5]
    start_minute     = 120
    duration_minutes = 180
  }
}

# The approval workflow is made in the console.
variable "access_workflow_id" {
  type = string
}

resource "syntra_product" "crm_licence" {
  name          = "CRM licence"
  slug          = "crm-licence"
  kind          = "application"
  status        = "active"
  workflow_id   = var.access_workflow_id
  duration_mode = "fixed"

  default_duration_minutes = 129600 # 90 days
  owner_person_id          = data.syntra_person.owner.id

  # Left out, nobody may request the product.
  audience_condition = jsonencode({
    all = [{ field = "contract.department", op = "equals", value = "Sales" }]
  })

  grants = [{
    resource_type = "application"
    resource_id   = syntra_application.crm.id
  }]
}
