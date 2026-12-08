-- A fifth class a tenant may hold for a second administrator: SSO and
-- federation configuration (SAML and OpenID Connect applications, upstream
-- identity providers and their group mappings). Both checks list only the
-- classes the code gates.
ALTER TABLE "Tenant" DROP CONSTRAINT "Tenant_privileged_change_classes_check";
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_privileged_change_classes_check" CHECK (
  "privilegedChangeClasses" <@ ARRAY['role_grant', 'admin_token', 'auth_policy', 'webhook_endpoint', 'federation_config']::TEXT[]
);

ALTER TABLE "PrivilegedChangeRequest" DROP CONSTRAINT "PrivilegedChangeRequest_class_check";
ALTER TABLE "PrivilegedChangeRequest" ADD CONSTRAINT "PrivilegedChangeRequest_class_check" CHECK ("changeClass" IN (
  'role_grant', 'admin_token', 'auth_policy', 'webhook_endpoint', 'federation_config', 'change_control'
));
