import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../../session/api.js';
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
 */

/** Rows shown per kind. A palette is a way to one record, not a list screen. */
const PER_SECTION = 5;
/** Characters before the server is asked. One letter matches half a directory. */
const MIN_QUERY = 2;
const DEBOUNCE_MS = 200;

interface Item {
  id: string;
  to: string;
  label: string;
  detail?: string | undefined;
  icon: IconName;
}

interface Section {
  key: string;
  label: ConsoleKey;
  items: Item[];
}

interface Named {
  id: string;
  name: string;
}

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
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const titleId = useId();

  // Applications and targets have no search of their own and are short lists:
  // read once per opening, filtered here.
  const lists = useRef<{ applications?: Promise<Named[]>; targets?: Promise<Named[]> }>({});

  const mayPeople = can('identity.read');
  const mayDirectory = can('directory.read');
  const mayApplications = can('access.read');
  const mayTargets = can('provision.read');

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
      setState('idle');
      lists.current = {};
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

  useEffect(() => {
    if (!open || needle.length < MIN_QUERY) {
      setRemote([]);
      setState('idle');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setState('loading');

    const named = (kind: 'applications' | 'targets'): Promise<Named[]> =>
      (lists.current[kind] ??= api<Record<string, Named[]>>(`/api/admin/${kind}`).then((body) => body[kind] ?? []));

    const timer = setTimeout(() => {
      const jobs: Promise<Section>[] = [];
      if (mayPeople) {
        jobs.push(
          searchPeople(needle, signal).then((found) => ({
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
      void Promise.allSettled(jobs).then((results) => {
        if (signal.aborted) return;
        const sections = results
          .flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
          .map((section) => ({ ...section, items: section.items.slice(0, PER_SECTION) }))
          .filter((section) => section.items.length > 0);
        setRemote(sections);
        // A kind that failed beside ones that answered is left out; only when
        // every kind failed is there nothing true to show.
        setState(jobs.length > 0 && results.every((result) => result.status === 'rejected') ? 'failed' : 'done');
      });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, needle, mayPeople, mayDirectory, mayApplications, mayTargets]);

  const sections = useMemo<Section[]>(
    () => [...(pages.length > 0 ? [{ key: 'pages', label: 'console.palette.pages' as ConsoleKey, items: pages }] : []), ...remote],
    [pages, remote],
  );
  const flat = useMemo(() => sections.flatMap((section) => section.items), [sections]);

  useEffect(() => setActive(0), [needle, remote]);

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
    // The palette closes when the path changes; choosing the page already
    // open changes nothing, so that one is closed here.
    if (item.to === pathname) setOpen(false);
    else navigate(item.to);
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
        aria-labelledby={titleId}
        onClose={() => setOpen(false)}
        onCancel={(event) => {
          event.preventDefault();
          setOpen(false);
        }}
        onClick={(event) => {
          // A click on the backdrop lands on the dialog element itself.
          if (event.target === dialogRef.current) setOpen(false);
        }}
        className="dialog-enter mx-auto mb-auto mt-[12vh] w-[min(36rem,calc(100vw-2rem))] rounded-panel border border-border-subtle bg-bg p-0 text-ink shadow-overlay backdrop:bg-ink/30"
      >
        {open && (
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
