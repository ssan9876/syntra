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
