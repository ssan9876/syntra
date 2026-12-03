import { useCallback } from 'react';
import { AsyncCombobox, type ComboOption } from '@syntra/ui';
import { api } from '../../session/api.js';

// Pickers that search the server for what was typed. The console's pickers
// used to be `<select>`s filled from the first 100 or 200 rows of a list, so
// anybody past them could not be chosen.

interface PersonRow {
  id: string;
  givenName: string;
  familyName: string;
  businessEmail?: string | null;
  externalId?: string | null;
}

/** How many matches one keystroke asks for. A picker is not a list screen. */
export const PERSON_SEARCH_PAGE = 20;

/**
 * One person-search request, shaped for `AsyncCombobox`.
 *
 * The directory list endpoint already searches names, external ids and
 * business email server-side (`?q=`), so the picker asks it rather than
 * filtering a first page in the browser. The detail line is what tells two
 * people with one name apart: their email, or failing that their HR id.
 */
export async function searchPeople(query: string, signal: AbortSignal): Promise<ComboOption[]> {
  const params = new URLSearchParams({ q: query.trim(), pageSize: String(PERSON_SEARCH_PAGE) });
  const result = await api<{ persons: PersonRow[] }>(`/api/admin/persons?${params.toString()}`, { signal });
  return result.persons.map((person) => ({
    value: person.id,
    label: `${person.givenName} ${person.familyName}`.trim(),
    detail: person.businessEmail ?? person.externalId ?? undefined,
  }));
}

interface UserRow {
  id: string;
  login: string;
  displayName: string;
}

/**
 * One account search (`/api/admin/users?q=`), which matches login, display
 * name and email. The login is the detail line: two "Sam Taylor"s never share
 * one.
 */
export async function searchUsers(
  query: string,
  signal: AbortSignal,
  { status }: { status?: 'active' | 'inactive' } = {},
): Promise<ComboOption[]> {
  const params = new URLSearchParams({ q: query.trim(), pageSize: String(PERSON_SEARCH_PAGE) });
  if (status) params.set('status', status);
  const result = await api<{ users: UserRow[] }>(`/api/admin/users?${params.toString()}`, { signal });
  return result.users.map((user) => ({
    value: user.id,
    label: user.displayName || user.login,
    detail: user.login,
  }));
}

interface GroupRow {
  id: string;
  name: string;
  description?: string | null;
}

/** One group search (`/api/admin/groups?q=`). */
export async function searchGroups(
  query: string,
  signal: AbortSignal,
  { status }: { status?: 'active' | 'inactive' } = {},
): Promise<ComboOption[]> {
  const params = new URLSearchParams({ q: query.trim(), pageSize: String(PERSON_SEARCH_PAGE) });
  if (status) params.set('status', status);
  const result = await api<{ groups: GroupRow[] }>(`/api/admin/groups?${params.toString()}`, { signal });
  return result.groups.map((group) => ({
    value: group.id,
    label: group.name,
    detail: group.description ?? undefined,
  }));
}

interface SearchPickerProps {
  label: string;
  value: ComboOption | null;
  onChange(option: ComboOption | null): void;
  name?: string | undefined;
  error?: string | undefined;
  warning?: string | undefined;
  /** Ids that cannot be the answer: existing members, the record itself. */
  exclude?: ReadonlySet<string> | undefined;
  /** Only active records. */
  activeOnly?: boolean | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}

/** An account chooser that searches every account, not a first page. */
export function UserPicker({ exclude, activeOnly, ...props }: SearchPickerProps) {
  const load = useCallback(
    async (query: string, signal: AbortSignal) =>
      (await searchUsers(query, signal, activeOnly ? { status: 'active' } : {})).filter(
        (option) => !exclude?.has(option.value),
      ),
    [exclude, activeOnly],
  );
  return <AsyncCombobox {...props} load={load} placeholder="Search name, login or email" />;
}

/** A group chooser that searches every group, not a first page. */
export function GroupPicker({ exclude, activeOnly, ...props }: SearchPickerProps) {
  const load = useCallback(
    async (query: string, signal: AbortSignal) =>
      (await searchGroups(query, signal, activeOnly ? { status: 'active' } : {})).filter(
        (option) => !exclude?.has(option.value),
      ),
    [exclude, activeOnly],
  );
  return <AsyncCombobox {...props} load={load} placeholder="Search group name" />;
}

/**
 * A person chooser that finds anybody in the directory, not the first two
 * hundred of them.
 */
export function PersonPicker({
  label,
  value,
  onChange,
  name,
  error,
  warning,
  exclude,
  className,
}: {
  label: string;
  value: ComboOption | null;
  onChange(option: ComboOption | null): void;
  name?: string | undefined;
  error?: string | undefined;
  warning?: string | undefined;
  /** A person who cannot be the answer — nobody manages themselves. */
  exclude?: string | undefined;
  className?: string | undefined;
}) {
  const load = useCallback(
    async (query: string, signal: AbortSignal) =>
      (await searchPeople(query, signal)).filter((option) => option.value !== exclude),
    [exclude],
  );
  return (
    <AsyncCombobox
      label={label}
      value={value}
      onChange={onChange}
      load={load}
      name={name}
      error={error}
      warning={warning}
      className={className}
      placeholder="Search name, email or HR id"
    />
  );
}
