import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Alert, Button } from '@syntra/ui';
import { api, problemMessage } from '../../session/api.js';
import { useCan } from '../../session/SessionProvider.js';
import { Icon, type IconName } from '../../components/icons.js';
import { useConsoleT, type ConsoleKey } from '../../i18n/console/index.js';
import { EMPLOYEE_WORK, GROUPS, OVERVIEW } from './AdminNav.js';
import { searchGroups, searchPeople, searchUsers } from './PickerNote.js';

/**
 * Search for the whole console, on Ctrl+K (⌘K on a Mac) or its button in the
 * header.
 *
 * The rail answers "where is the Groups page"; nothing answered "where is
 * Jane Doe". Finding one person meant opening Users, choosing the right tab
 * and searching there, and the same again for a group, an application or a
 * target. This is one box for all of them, and for every page the rail links.
 *
 * It offers only what the reader may open: each kind of record is searched
 * when they hold the permission its list asks for, exactly as the rail hides
 * a link. The server refuses the rest either way.
 *
 * It also offers actions, under the same rule: each is listed when the reader
 * holds the permission its request asks for. One that opens a form or a page
 * is a navigation. One that changes something asks first, in the palette,
 * naming what it is about to run; Enter on a result never sends a request
 * that writes.
 */

/** Rows shown per kind. A palette is a way to one record, not a list screen. */
const PER_SECTION = 5;
/** Characters before the server is asked. One letter matches half a directory. */
const MIN_QUERY = 2;
const DEBOUNCE_MS = 200;

interface Item {
  id: string;
  /** Where choosing it goes. Unused when `confirm` is set. */
  to: string;
  label: string;
  detail?: string | undefined;
  icon: IconName;
  /** Matched as the label is, never shown. */
  keywords?: string | undefined;
  /** Set on an action that changes something: asked about before it is sent. */
  confirm?: Confirm | undefined;
}

/** A request the palette sends only after the reader confirms it. */
interface Confirm {
  /** The object's name, for the question and for a failure. */
  name: string;
  /** `POST`ed with no body. */
  path: string;
  /** Where the page that reports on it is, given the response. */
  landing: (body: { id?: string }) => string;
}

interface Section {
  key: string;
  label: ConsoleKey;
  items: Item[];
}

interface Named {
  id: string;
  name: string;
  enabled?: boolean;
}

/** The short lists read once per opening, and where each comes from. */
const LISTS = {
  applications: { path: '/api/admin/applications', key: 'applications' },
  targets: { path: '/api/admin/targets', key: 'targets' },
  sources: { path: '/api/admin/sources', key: 'sources' },
  personSources: { path: '/api/admin/person-sources', key: 'sources' },
} as const;
type ListName = keyof typeof LISTS;

type RemoteState = 'idle' | 'loading' | 'done' | 'failed';

const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');
const SHORTCUT = isMac ? '⌘K' : 'Ctrl K';

function matches(text: unknown, query: string): boolean {
  return typeof text === 'string' && text.toLocaleLowerCase().includes(query);
}

export function CommandPalette() {
  const t = useConsoleT();
  const can = useCan();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [remote, setRemote] = useState<Section[]>([]);
  const [state, setState] = useState<RemoteState>('idle');
  const [active, setActive] = useState(0);
  const [remoteActions, setRemoteActions] = useState<Item[]>([]);
  const [pending, setPending] = useState<Confirm | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  /** Counts openings, so an answer to a palette since closed is not followed. */
  const opening = useRef(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const titleId = useId();
  const questionId = useId();

  // Applications and targets have no search of their own and are short lists:
  // read once per opening, filtered here.
  const lists = useRef<Partial<Record<ListName, Promise<Named[]>>>>({});

  const mayPeople = can('identity.read');
  const mayDirectory = can('directory.read');
  const mayApplications = can('access.read');
  const mayTargets = can('provision.read');
  // The permission each request asks for, as the pages' own buttons do.
  const mayAddPerson = can('identity.write');
  const mayAddGroup = can('directory.write');
  const mayAddApplication = can('access.manage');
  const mayAddTarget = can('provision.manage');
  const mayRunTargets = mayTargets && can('provision.manage');
  const mayAddSource = can('sync.manage');
  const mayRunSources = can('sync.read') && can('sync.manage');
  const mayExplainAccess = mayPeople && can('provision.read');

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen((current) => !current);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    // jsdom has no `showModal`; the attribute keeps the content testable.
    if (open && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      inputRef.current?.focus();
    } else if (!open && dialog.open) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }
    if (!open) {
      setQuery('');
      setRemote([]);
      setRemoteActions([]);
      setState('idle');
      setPending(null);
      setSending(false);
      setProblem(null);
      lists.current = {};
      opening.current += 1;
    }
  }, [open]);

  // Following a result is a navigation; so is the back button.
  useEffect(() => setOpen(false), [pathname]);

  const needle = query.trim().toLocaleLowerCase();

  const pages = useMemo<Item[]>(() => {
    const all = [
      { item: OVERVIEW, group: null as ConsoleKey | null },
      { item: EMPLOYEE_WORK, group: null as ConsoleKey | null },
      ...GROUPS.flatMap((group) => group.items.map((item) => ({ item, group: group.label as ConsoleKey | null }))),
    ];
    return all
      // Overview asks for no permission, and `can('')` is false.
      .filter(({ item }) => item.permission === '' || can(item.permission))
      .map(({ item, group }) => ({
        id: `page:${item.to}`,
        to: item.to,
        label: t(item.label),
        detail: group ? t(group) : undefined,
        icon: item.icon,
      }))
      .filter((item) => needle === '' || matches(item.label, needle) || (item.detail ? matches(item.detail, needle) : false));
  }, [can, t, needle]);

  // The forms and pages the console already has for making something new.
  const creates = useMemo<Item[]>(() => {
    if (needle === '') return [];
    const all: (Item | false)[] = [
      mayAddPerson && {
        id: 'action:new-person',
        to: '/admin/people/new',
        label: t('console.palette.add_someone'),
        detail: t('console.palette.people'),
        keywords: t('console.palette.add_someone_keywords'),
        icon: 'users',
      },
      mayAddGroup && {
        id: 'action:new-group',
        to: '/admin/groups?new=1',
        label: t('console.palette.new_group'),
        detail: t('console.nav.groups'),
        icon: 'groups',
      },
      mayAddApplication && {
        id: 'action:add-application-catalog',
        to: '/admin/applications?add=catalog',
        label: t('console.palette.add_application_catalog'),
        detail: t('console.nav.applications'),
        icon: 'applications',
      },
      mayAddApplication && {
        id: 'action:add-application-hand',
        to: '/admin/applications?add=hand',
        label: t('console.palette.add_application_hand'),
        detail: t('console.nav.applications'),
        icon: 'applications',
      },
      mayAddTarget && {
        id: 'action:new-target',
        to: '/admin/targets/new',
        label: t('targets.new'),
        detail: t('console.nav.targets'),
        icon: 'targets',
      },
      mayAddSource && {
        id: 'action:new-source',
        to: '/admin/sources/new',
        label: t('console.palette.new_directory_source'),
        detail: t('console.nav.sources'),
        icon: 'sources',
      },
      mayAddSource && {
        id: 'action:new-person-source',
        to: '/admin/person-sources/new',
        label: t('console.palette.new_hr_feed'),
        detail: t('console.nav.sources'),
        icon: 'sources',
      },
    ];
    return all
      .filter((item): item is Item => item !== false)
      .filter((item) => matches(item.label, needle) || matches(item.detail, needle) || matches(item.keywords, needle));
  }, [t, needle, mayAddPerson, mayAddGroup, mayAddApplication, mayAddTarget, mayAddSource]);

  useEffect(() => {
    if (!open || needle.length < MIN_QUERY) {
      setRemote([]);
      setRemoteActions([]);
      setState('idle');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setState('loading');

    const named = (kind: ListName): Promise<Named[]> =>
      (lists.current[kind] ??= api<Record<string, Named[]>>(LISTS[kind].path).then((body) => body[LISTS[kind].key] ?? []));

    /**
     * "Run now" for each enabled row of a list, as an action that asks first.
     * A disabled source is refused by the server and a disabled target's run
     * is dropped by the worker, so neither is offered.
     */
    const runs = (
      kind: ListName,
      detail: ConsoleKey,
      icon: IconName,
      path: (id: string) => string,
      landing: (id: string, body: { id?: string }) => string,
    ): Promise<Section> =>
      named(kind).then((rows) => ({
        key: `actions:${kind}`,
        label: 'console.palette.actions',
        items: rows
          .filter((row) => row.enabled !== false)
          .map((row) => ({
            id: `run:${kind}:${row.id}`,
            to: '',
            label: t('console.palette.run_now', { name: row.name }),
            detail: t(detail),
            icon,
            confirm: { name: row.name, path: path(row.id), landing: (body: { id?: string }) => landing(row.id, body) },
          }))
          .filter((item) => matches(item.label, needle) || matches(item.detail, needle)),
      }));

    const timer = setTimeout(() => {
      const jobs: Promise<Section>[] = [];
      if (mayPeople) {
        const people = searchPeople(needle, signal);
        if (mayExplainAccess) {
          jobs.push(
            people.then((found) => ({
              key: 'actions:people',
              label: 'console.palette.actions',
              items: found.map((p) => ({
                id: `access:${p.value}`,
                to: `/admin/people/${p.value}/access`,
                label: t('console.palette.explain_access', { name: p.label }),
                detail: p.detail,
                icon: 'users',
              })),
            })),
          );
        }
        jobs.push(
          people.then((found) => ({
            key: 'people',
            label: 'console.palette.people',
            items: found.map((p) => ({ id: `person:${p.value}`, to: `/admin/people/${p.value}`, label: p.label, detail: p.detail, icon: 'users' })),
          })),
        );
      }
      if (mayDirectory) {
        jobs.push(
          searchUsers(needle, signal).then((found) => ({
            key: 'accounts',
            label: 'console.palette.accounts',
            items: found.map((u) => ({ id: `account:${u.value}`, to: `/admin/users/${u.value}`, label: u.label, detail: u.detail, icon: 'users' })),
          })),
          searchGroups(needle, signal).then((found) => ({
            key: 'groups',
            label: 'console.palette.groups',
            items: found.map((g) => ({ id: `group:${g.value}`, to: `/admin/groups/${g.value}`, label: g.label, detail: g.detail, icon: 'groups' })),
          })),
        );
      }
      if (mayApplications) {
        jobs.push(
          named('applications').then((rows) => ({
            key: 'applications',
            label: 'console.palette.applications',
            items: rows
              .filter((row) => matches(row.name, needle))
              .map((row) => ({ id: `application:${row.id}`, to: `/admin/applications/${row.id}`, label: row.name, icon: 'applications' })),
          })),
        );
      }
      if (mayTargets) {
        jobs.push(
          named('targets').then((rows) => ({
            key: 'targets',
            label: 'console.palette.targets',
            items: rows
              .filter((row) => matches(row.name, needle))
              .map((row) => ({ id: `target:${row.id}`, to: `/admin/targets/${row.id}`, label: row.name, icon: 'targets' })),
          })),
        );
      }
      if (mayRunSources) {
        jobs.push(
          runs('sources', 'console.palette.kind_directory_source', 'sources', (id) => `/api/admin/sources/${id}/run`, (_id, body) => `/admin/sync-runs/${body.id ?? ''}`),
          runs('personSources', 'console.palette.kind_hr_feed', 'sources', (id) => `/api/admin/person-sources/${id}/run`, (_id, body) => `/admin/person-import-runs/${body.id ?? ''}`),
        );
      }
      if (mayRunTargets) {
        jobs.push(runs('targets', 'console.palette.kind_target', 'targets', (id) => `/api/admin/targets/${id}/runs`, (id) => `/admin/targets/${id}/runs`));
      }
      void Promise.allSettled(jobs).then((results) => {
        if (signal.aborted) return;
        const answered = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
        const sections = answered
          .filter((section) => !section.key.startsWith('actions:'))
          .map((section) => ({ ...section, items: section.items.slice(0, PER_SECTION) }))
          .filter((section) => section.items.length > 0);
        setRemote(sections);
        setRemoteActions(
          answered
            .filter((section) => section.key.startsWith('actions:'))
            .flatMap((section) => section.items)
            .slice(0, PER_SECTION),
        );
        // A kind that failed beside ones that answered is left out; only when
        // every kind failed is there nothing true to show.
        setState(jobs.length > 0 && results.every((result) => result.status === 'rejected') ? 'failed' : 'done');
      });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, needle, t, mayPeople, mayDirectory, mayApplications, mayTargets, mayExplainAccess, mayRunSources, mayRunTargets]);

  // Actions come last: the first result, the one Enter takes, stays a place.
  const sections = useMemo<Section[]>(() => {
    const actions = [...creates, ...remoteActions];
    return [
      ...(pages.length > 0 ? [{ key: 'pages', label: 'console.palette.pages' as ConsoleKey, items: pages }] : []),
      ...remote,
      ...(actions.length > 0 ? [{ key: 'actions', label: 'console.palette.actions' as ConsoleKey, items: actions }] : []),
    ];
  }, [pages, remote, creates, remoteActions]);
  const flat = useMemo(() => sections.flatMap((section) => section.items), [sections]);

  useEffect(() => setActive(0), [needle, remote, remoteActions]);

  const optionId = (index: number) => `${listId}-option-${index}`;

  useEffect(() => {
    if (!open) return;
    const row = document.getElementById(optionId(active));
    if (typeof row?.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
    // `optionId` only reads `listId`, which never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, open]);

  const go = (item: Item | undefined) => {
    if (!item) return;
    if (item.confirm) {
      setProblem(null);
      setPending(item.confirm);
      return;
    }
    // The palette closes when the path changes. A form on the page already
    // open, or the page itself, changes no path, so those are closed here.
    if (item.to !== pathname) navigate(item.to);
    if (item.to.split('?')[0] === pathname) setOpen(false);
  };

  // The question takes the focus, on the button that answers it.
  useEffect(() => {
    if (pending) confirmRef.current?.focus();
  }, [pending]);

  const back = () => {
    if (sending) return;
    setPending(null);
    setProblem(null);
    // The input is mounted again by the render this causes.
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const send = async (confirm: Confirm) => {
    const asked = opening.current;
    setSending(true);
    setProblem(null);
    try {
      const body = await api<{ id?: string } | undefined>(confirm.path, { method: 'POST' });
      if (asked !== opening.current) return;
      navigate(confirm.landing(body ?? {}));
      setOpen(false);
    } catch (cause) {
      if (asked !== opening.current) return;
      setProblem(problemMessage(cause, t('console.palette.run_failed', { name: confirm.name })));
    } finally {
      if (asked === opening.current) setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((index) => (flat.length === 0 ? 0 : (index + 1) % flat.length));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => (flat.length === 0 ? 0 : (index - 1 + flat.length) % flat.length));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      // A held key is one decision, and must not reach the question it opens.
      if (event.repeat) return;
      go(flat[active]);
    }
  };

  const searched = needle.length >= MIN_QUERY;
  let index = -1;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-keyshortcuts="Control+K Meta+K"
        className="flex items-center gap-2 rounded-control border border-border-control bg-bg px-2 py-1.5 text-sm text-muted transition-colors duration-150 ease-out-quart hover:border-border-strong hover:text-ink sm:min-w-44 sm:px-2.5"
      >
        <SearchGlyph />
        <span className="flex-1 text-left max-sm:sr-only">{t('console.palette.open')}</span>
        <kbd className="hidden rounded-sm border border-border-subtle bg-bg px-1 font-sans text-xs text-muted sm:inline">{SHORTCUT}</kbd>
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={pending ? questionId : titleId}
        onClose={() => setOpen(false)}
        onCancel={(event) => {
          event.preventDefault();
          // Escape leaves the question first, then the palette.
          if (pending) back();
          else setOpen(false);
        }}
        onClick={(event) => {
          // A click on the backdrop lands on the dialog element itself.
          if (event.target === dialogRef.current) setOpen(false);
        }}
        className="dialog-enter mx-auto mb-auto mt-[12vh] w-[min(36rem,calc(100vw-2rem))] rounded-panel border border-border-subtle bg-bg p-0 text-ink shadow-overlay backdrop:bg-ink/30"
      >
        {open && pending && (
          <div
            className="p-4"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                back();
              }
            }}
          >
            <h2 id={questionId} className="text-md font-semibold text-ink">
              {t('console.palette.run_confirm', { name: pending.name })}
            </h2>
            {problem && (
              <div className="mt-3">
                <Alert tone="danger">{problem}</Alert>
              </div>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="secondary" onClick={back} disabled={sending}>
                {t('common.cancel')}
              </Button>
              <Button
                ref={confirmRef}
                variant="primary"
                loading={sending}
                onKeyDown={(event) => {
                  // The Enter that opened the question, still held.
                  if (event.repeat) event.preventDefault();
                }}
                onClick={() => void send(pending)}
              >
                {t('console.palette.run_confirm_button')}
              </Button>
            </div>
          </div>
        )}
        {open && !pending && (
          <div>
            <h2 id={titleId} className="sr-only">
              {t('console.palette.title')}
            </h2>
            <div className="flex items-center gap-2.5 border-b border-border-subtle px-4">
              <SearchGlyph />
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-expanded={flat.length > 0}
                aria-controls={listId}
                aria-activedescendant={flat.length > 0 ? optionId(active) : undefined}
                aria-autocomplete="list"
                aria-label={t('console.palette.title')}
                autoComplete="off"
                spellCheck={false}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onKeyDown}
                placeholder={t('console.palette.placeholder')}
                className="min-w-0 flex-1 bg-transparent py-3.5 text-base text-ink outline-none placeholder:text-muted"
              />
            </div>
            <div id={listId} role="listbox" aria-label={t('console.palette.title')} className="max-h-[min(24rem,60vh)] overflow-y-auto p-2">
              {sections.map((section) => (
                <div key={section.key} role="group" aria-label={t(section.label)} className="mb-1 last:mb-0">
                  <div aria-hidden="true" className="px-2.5 pb-1 pt-2 text-xs font-semibold tracking-wide text-muted">
                    {t(section.label)}
                  </div>
                  {section.items.map((item) => {
                    index += 1;
                    const mine = index;
                    const selected = mine === active;
                    return (
                      <div
                        key={item.id}
                        id={optionId(mine)}
                        role="option"
                        aria-selected={selected}
                        onMouseMove={() => setActive(mine)}
                        onClick={() => go(item)}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-control px-2.5 py-2 text-sm ${selected ? 'bg-primary-soft text-ink' : 'text-ink/90'}`}
                      >
                        <Icon name={item.icon} className="size-4" />
                        <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
                        {item.detail && <span className="max-w-[45%] truncate text-xs text-muted">{item.detail}</span>}
                      </div>
                    );
                  })}
                </div>
              ))}
              <p role="status" className={flat.length === 0 || state === 'loading' || state === 'failed' ? 'px-2.5 py-2 text-sm text-muted' : 'sr-only'}>
                {state === 'loading'
                  ? t('console.palette.searching')
                  : state === 'failed'
                    ? t('console.palette.failed')
                    : flat.length === 0
                      ? searched
                        ? t('console.palette.none', { query: query.trim() })
                        : t('console.palette.keep_typing')
                      : ''}
              </p>
            </div>
          </div>
        )}
      </dialog>
    </>
  );
}

function SearchGlyph() {
  return (
    <svg viewBox="0 0 16 16" className="size-4 shrink-0 text-muted" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.5 10.5 3 3" />
    </svg>
  );
}
