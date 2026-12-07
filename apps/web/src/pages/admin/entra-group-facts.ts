import type { ConsoleT } from '../../i18n/console/index.js';

/** The group facts the API reports for an entitlement; all optional, Entra only. */
export interface GroupFacts {
  groupKind?: string | null;
  membershipKind?: string | null;
  onPremisesSynced?: boolean;
  roleAssignable?: boolean;
  hasGroupMembers?: boolean | null;
}

const KIND_KEYS = {
  security: 'entra.kind_security',
  microsoft365: 'entra.kind_microsoft365',
  mailEnabledSecurity: 'entra.kind_mailEnabledSecurity',
  distribution: 'entra.kind_distribution',
} as const;

/**
 * The words that describe an Entra group: its kind, then dynamic, synced,
 * role-assignable and nested where they apply. Empty for a group of another
 * target, which reports none of these.
 */
export function groupKindLabels(t: ConsoleT, facts: GroupFacts): string[] {
  const labels: string[] = [];
  const kind = facts.groupKind;
  if (kind !== null && kind !== undefined && kind in KIND_KEYS) {
    labels.push(t(KIND_KEYS[kind as keyof typeof KIND_KEYS]));
  }
  if (facts.membershipKind === 'dynamic') labels.push(t('entra.kind_dynamic'));
  if (facts.onPremisesSynced === true) labels.push(t('entra.kind_on_premises'));
  if (facts.roleAssignable === true) labels.push(t('entra.kind_role_assignable'));
  if (facts.hasGroupMembers === true) labels.push(t('entra.has_nested_groups'));
  return labels;
}
