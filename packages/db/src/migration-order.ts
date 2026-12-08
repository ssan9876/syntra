/**
 * A new migration must not sort before the migrations production already
 * applied.
 *
 * The tree now holds many migrations hand-named with dates ahead of the real
 * clock, from `20260825000000` through the newest in `KNOWN_MIGRATIONS`, and
 * the lab has applied all of them. `prisma migrate dev` names what it
 * generates with the REAL timestamp, so a migration written today sorts
 * before those.
 *
 * That matters because the two orders are not the same order:
 *
 *   - `prisma migrate deploy` replays in NAME order on a fresh database, so
 *     the new migration runs BEFORE the six.
 *   - The lab applied the six already, so there it runs AFTER them.
 *   - And `migrate dev` diffs against a shadow database holding the FULL end
 *     state, including their columns -- so the migration it writes may
 *     legitimately reference `OrgUnit.status`, `Tenant.additionalDomains` or
 *     `UpstreamIdp.allowLoginAdoption`.
 *
 * A fresh replay then hits those references before the columns exist. In the
 * good case CI fails loudly; in the bad case a data backfill computes over
 * different state than it did on the lab database and nothing anywhere
 * reports it. `migrationState()` compares name SETS, so the readiness check
 * cannot see it either.
 *
 * The rule: name new migrations above the floor.
 *
 *   npx prisma migrate dev --create-only --name add_a_column
 *   mv prisma/migrations/2026082X.._add_a_column \
 *      prisma/migrations/20260831000000_add_a_column
 *
 * Blocks were allocated per remediation plan.
 *
 * The real clock has passed the floor, so a freshly generated name no longer
 * trips it. The same hazard remains for a migration written on a branch and
 * merged after a later-named one shipped: `KNOWN_MIGRATIONS` is append-only
 * and must stay in name order, so appending a name that sorts before the
 * current last entry fails `migrationListProblems`.
 */

/**
 * Migrations named at or below this must not be added. It is the highest
 * hand-dated name in the tree.
 */
export const MIGRATION_NAME_FLOOR = '20260928000000';

/**
 * Every migration in the tree, in the order they shipped. Append a new
 * migration at the END; its name must sort after the entry above it. The test
 * asserts this list matches the directory and is in name order, so a name
 * that would replay before migrations already applied fails there.
 */
export const KNOWN_MIGRATIONS: readonly string[] = [
  '20260814232309_init',
  '20260814234738_directory',
  '20260814234940_identity',
  '20260814235217_audit',
  '20260814235439_vault',
  '20260814235641_rbac',
  '20260814235900_rbac_unscoped_unique',
  '20260815000500_auth',
  '20260815010000_directory_sync',
  '20260815020000_mapping_failures',
  '20260815030000_source_directory_fk',
  '20260816000000_access_1',
  '20260817000000_access_2',
  '20260818000000_saml_request_browser_binding',
  '20260818010000_saml_require_signed_authn_requests',
  '20260819000000_oidc_artifact_account_index',
  '20260819010000_federation_request_browser_binding',
  '20260819020000_federation_request_expected_response_to',
  '20260819030000_saml_config_unique_entity_id',
  '20260820000000_provision_targets',
  '20260821000000_provision_run_last_progress',
  '20260822000000_target_paired_source_fk',
  '20260823000000_automate_requests',
  '20260824000000_govern_inventory',
  '20260824020657_directory_writeback',
  '20260825000000_govern_campaigns',
  '20260826000000_govern_exceptions',
  '20260827000000_sync_change_status_index',
  '20260828000000_upstream_login_adoption',
  '20260829000000_tenant_additional_domains',
  '20260830000000_org_unit_status',
  '20260831000000_campaign_revocation_vocabulary',
  '20260903000000_builtin_role_permissions',
  '20260904000000_membership_index_and_one_per_uniques',
  '20260905000000_deployment_manage_backfill',
  '20260906000000_writeback_delete',
  '20260907000000_directory_delete_backfill',
  '20260908000000_login_lockout',
  '20260909000000_password_ageing',
  '20260910000000_webhook_endpoints',
  '20260911000000_application_catalog_key',
  '20260912000000_account_placement',
  '20260913000000_delegated_tasks',
  '20260914000000_application_category',
  '20260915000000_claim_mapping_sets',
  '20260916000000_email_otp',
  '20260917000000_policy_device_country',
  '20260918000000_tenant_branding',
  '20260919000000_wsfed_enabled',
  '20260920000000_parked_request_protocol',
  '20260921000000_org_unit_container',
  '20260922000000_user_duplicate_guards',
  '20260923000000_password_must_change',
  '20260924000000_email_guard_active_only',
  '20260925000000_person_sources',
  '20260926000000_builtin_role_permissions_repair',
  '20260927000000_missing_fk_indexes',
  '20260928000000_tenant_foreign_keys',
  '20260929000000_session_origin',
  '20260930000000_backchannel_logout',
  '20261001000000_logout_delivery_subject',
  '20261002000000_api_tokens',
  '20261003000000_person_list_indexes',
  '20261004000000_lifecycle_operations',
  '20261005000000_person_provision_receipts',
  '20261006000000_http_target_encrypted_transport',
  '20261007000000_lifecycle_hardening',
  '20261008000000_entra_target_transport',
  '20261009000000_lifecycle_concurrency',
  '20261010000000_target_transport_not_null',
  '20261011000000_lifecycle_open_queue_index',
  '20261012000000_lifecycle_operation_retention',
  '20261013000000_lifecycle_legal_holds',
  '20261014000000_lifecycle_case_history',
  '20261015000000_target_external_write_stop',
  '20261016000000_target_maintenance_window',
  '20261017000000_person_duplicate_review',
  '20261018000000_person_duplicate_review_rls',
  '20261019000000_person_source_links',
  '20261020000000_duplicate_review_link_resolution',
  '20261021000000_identity_reference_values',
  '20261022000000_profile_sensitive_mapping_approval',
  '20261023120000_tenant_external_write_stop',
  '20261024043000_tenant_session_policy',
  '20261025100000_tenant_deletion_execution',
  '20261026004500_run_cooperative_cancellation',
  '20261027173100_replica_safe_state',
  '20261028091500_adapter_capability_rollout',
  '20261029090000_audit_correlation_id',
  '20261030120000_data_exports_audit_search',
  '20261031000000_audit_correlation_index',
  '20261101143117_privileged_change_break_glass',
  '20261102090000_credential_lifecycle',
  '20261103101500_support_bundle_export_kind',
  '20261104090000_privacy_data_subject_requests',
  '20261105000000_tenant_support_destination',
  '20261105010000_application_icons',
  '20261106000000_user_service_account',
  '20261106090000_credential_pickup',
  '20261106120000_held_action_approvals',
  '20261107000000_mirror_org_units',
  '20261108000000_incident_state',
  '20261109000000_email_domains',
  '20261110000000_person_email_unique',
  '20261111000000_data_deletion_role',
  '20261112000000_target_delete_after_days',
  '20261113000000_person_purge_policy',
  '20261114000000_saml_sign_response',
  '20261115000000_group_membership_rules',
  '20261116000000_target_sync_password',
  '20261117000000_catalog_templates',
  '20261118000000_target_person_exclusions',
  '20261119000000_restore_hold',
  '20261120000000_audit_streams',
  '20261121000000_audit_stream_history',
  '20261122000000_remote_target_transport',
  '20261202100000_operator_tenant',
  '20261202100001_factor_failures',
  '20261202200000_delivery_claims',
  '20261202300000_provision_action_revocation_order_index',
  '20261204000000_lifecycle_step_handoff',
  '20261204000100_hourly_access_grants',
  '20261205000000_grant_expiry_hold',
  '20261205010000_access_delete_backfill',
  '20261205020000_group_name_unique_active',
  '20261205030000_product_slug_unique_unretired',
  '20261205040000_ldap_interface',
  '20261208010000_welcome_email',
  '20261209010000_upstream_group_mapping',
  '20261209020000_forward_auth',
  '20261209030000_person_source_http_transport',
  '20261209040000_breached_passwords',
  '20261209060000_oidc_device_grant',
  '20261209070000_saml_slo_propagation',
  '20261209090000_entra_group_kinds',
  '20261209100000_dormant_accounts',
  '20261209120000_role_mining',
  '20261209130000_scheduled_reports',
  '20261209140000_chat_approvals',
  '20261209150000_ssh_certificates',
  '20261209160000_radius_interface',
  '20261209170000_kerberos_sign_in',
  '20261210000000_federation_config_change_class',
  '20261211000000_target_credentials_change_class',
  '20261212000000_source_credentials_change_class',
];

/**
 * The migrations that break the rule: at or below the floor, and not already
 * part of the tree.
 */
export function migrationsBelowFloor(names: string[], floor: string): string[] {
  const known = new Set(KNOWN_MIGRATIONS);
  return names
    .filter((name) => !known.has(name))
    .filter((name) => name <= floor)
    .sort();
}

const MIGRATION_NAME = /^\d{14}_[a-z0-9_]+$/;

/**
 * What is wrong with a migration list as written: a name not in
 * `<14-digit timestamp>_<snake_case>` form, a duplicate, or a name that does
 * not sort after the one before it. Empty when the list is valid.
 */
export function migrationListProblems(names: readonly string[]): string[] {
  const problems: string[] = [];
  names.forEach((name, index) => {
    if (!MIGRATION_NAME.test(name)) problems.push(`${name}: not <timestamp>_<name>`);
    const previous = names[index - 1];
    if (previous === undefined) return;
    if (name === previous) problems.push(`${name}: listed twice`);
    else if (name < previous) problems.push(`${name}: sorts before ${previous}, listed above it`);
  });
  return problems;
}
