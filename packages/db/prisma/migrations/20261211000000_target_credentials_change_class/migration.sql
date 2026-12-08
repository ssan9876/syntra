-- A sixth class a tenant may hold for a second administrator: target system
-- credentials (replacing a target's credential, changing where it is sent,
-- and cutting over a staged rotation for a target). Both checks list only
-- the classes the code gates.
ALTER TABLE "Tenant" DROP CONSTRAINT "Tenant_privileged_change_classes_check";
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_privileged_change_classes_check" CHECK (
  "privilegedChangeClasses" <@ ARRAY['role_grant', 'admin_token', 'auth_policy', 'webhook_endpoint', 'federation_config', 'target_credentials']::TEXT[]
);

ALTER TABLE "PrivilegedChangeRequest" DROP CONSTRAINT "PrivilegedChangeRequest_class_check";
ALTER TABLE "PrivilegedChangeRequest" ADD CONSTRAINT "PrivilegedChangeRequest_class_check" CHECK ("changeClass" IN (
  'role_grant', 'admin_token', 'auth_policy', 'webhook_endpoint', 'federation_config', 'target_credentials', 'change_control'
));
