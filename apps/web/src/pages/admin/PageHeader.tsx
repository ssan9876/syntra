import { createContext, useContext, useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useInRouterContext, useLocation } from 'react-router-dom';
import { useDocumentTitle } from '../../branding/BrandProvider.js';
import { Breadcrumbs, useRememberTitle } from './Breadcrumbs.js';

/**
 * The top of every console page: what this is, and what you can do to it.
 *
 * The description is gone, and the prop with it. Fifty-five pages carried one,
 * and read together they were an argument against themselves: several existed
 * only to explain a split in the navigation ("their sign-in accounts are
 * listed under Users"), several restated the title in a longer sentence, and
 * the rest described what the table underneath already showed. A reader
 * arriving mid-task confirms where they are in one glance and stops looking —
 * a paragraph they never read is a paragraph that pushed the content down.
 *
 * The prop is removed rather than left unused on purpose. An optional
 * `description` that nobody passes is an invitation, and this came back once
 * already. Anything genuinely load-bearing has somewhere better to be: a
 * consequence belongs on the control it affects as a `warning`, a value
 * belongs in the body as a labelled value, and an explanation of the
 * navigation means the navigation is wrong.
 */
const Embedded = createContext(false);

/**
 * A page shown as a tab of another page. Its `PageHeader` then renders its
 * status and actions only: the title, the document title and the breadcrumb
 * belong to the page holding the tabs, and the tab already names this one.
 */
export function EmbeddedPage({ children }: { children: ReactNode }) {
  return <Embedded.Provider value={true}>{children}</Embedded.Provider>;
}

interface PageHeaderProps {
  title: string;
  /**
   * The record's one-word state, beside its name: a `StateBadge`, never a
   * sentence. "Ready for work", "Blocked", "Inactive". A record page answers
   * "is this all right" before anything else is read, and the heading is
   * where the eye lands first.
   */
  status?: ReactNode;
  actions?: ReactNode;
}

export function PageHeader(props: PageHeaderProps) {
  if (useContext(Embedded)) {
    const { status, actions } = props;
    if (!status && !actions) return null;
    return (
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">{status}</div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
    );
  }
  return <FullPageHeader {...props} />;
}

function FullPageHeader({ title, status, actions }: PageHeaderProps) {
  // Outside a router -- a component test rendering a page bare -- there is no
  // location to derive a trail from, and the page should still render.
  const routed = useInRouterContext();
  const heading = useRef<HTMLHeadingElement>(null);
  useDocumentTitle(title);
  return (
    <header className="mb-5">
      {routed && <RoutedTrail title={title} heading={heading} />}
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h1
            ref={heading}
            tabIndex={-1}
            className="min-w-0 text-xl font-semibold text-ink outline-none"
          >
            {title}
          </h1>
          {status}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}

// The pathname the last page header was shown for. Module-level because each
// page mounts its own header.
let shownFor: string | null = null;

function RoutedTrail({
  title,
  heading,
}: {
  title: string;
  heading: RefObject<HTMLHeadingElement | null>;
}) {
  useRememberTitle(title);
  const { pathname } = useLocation();
  useEffect(() => {
    const previous = shownFor;
    shownFor = pathname;
    // After a navigation, not on the first load and not on a tab change
    // (same path, new query). Focus moves to the heading so a screen reader
    // announces the new page, unless the page has already put it in a field.
    if (previous === null || previous === pathname) return;
    const active = document.activeElement;
    const main = document.getElementById('main');
    if (active && active !== document.body && main?.contains(active)) return;
    heading.current?.focus({ preventScroll: true });
  }, [pathname, heading]);
  return <Breadcrumbs />;
}

export interface Fact {
  label: string;
  value: ReactNode;
}

/**
 * The facts that identify a record, under its title.
 *
 * Removing `description` turned up three pages where the prop was not
 * carrying prose at all — it held the source a run belonged to, the instant a
 * snapshot was assembled, an application's client ID. Deleting those with the
 * sentences around them would have lost real information, so they get a shape
 * of their own.
 *
 * It is a list of label/value pairs and not a slot for free text, and that is
 * the entire point. `description` was removed because an open slot next to a
 * title gets filled, and eventually filled with a paragraph; a pair cannot
 * become a paragraph without looking obviously wrong. The constraint is the
 * design.
 */
export function PageFacts({ facts }: { facts: Fact[] }) {
  if (facts.length === 0) return null;
  return (
    <dl className="-mt-2 mb-5 flex flex-wrap gap-x-8 gap-y-2 border-b border-border-subtle pb-4">
      {facts.map((fact) => (
        <div key={fact.label}>
          <dt className="text-sm font-medium text-muted">{fact.label}</dt>
          <dd className="mt-0.5 font-medium text-ink tabular-nums">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}
