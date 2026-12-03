import { Fragment, type ReactElement } from 'react';
import { useParams } from 'react-router-dom';

/**
 * Remounts its page when the route's parameters change.
 *
 * React Router keeps an element mounted when only `:id` changes, so a page
 * reached from a link on another record of the same kind (a parent unit, the
 * next run) kept the previous record's form, selection and open dialogs. A key
 * per record gives each one a fresh page.
 */
export function KeyedByParams({ children }: { children: ReactElement }) {
  const params = useParams();
  const key = Object.entries(params)
    // `*` is the parent route's splat: the whole remaining path.
    .filter(([name]) => name !== '*')
    .map(([name, value]) => `${name}=${value ?? ''}`)
    .join('&');
  return <Fragment key={key}>{children}</Fragment>;
}
