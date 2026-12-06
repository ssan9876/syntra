import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { CommandPalette } from './CommandPalette.js';

const granted = new Set<string>();

vi.mock('../../session/SessionProvider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../session/SessionProvider.js')>()),
  // As the real one: no permission is held unless granted, the empty one included.
  useCan: () => (permission: string) => granted.has(permission),
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let requests: string[] = [];
/** Every request that was not a read, as `METHOD path`. */
let writes: string[] = [];
let answers: Record<string, () => Response> = {};

beforeEach(() => {
  granted.clear();
  requests = [];
  writes = [];
  answers = {
    '/api/admin/persons': () => json({ persons: [{ id: 'p1', givenName: 'Jane', familyName: 'Doe', businessEmail: 'jane@acme.test' }] }),
    '/api/admin/users': () => json({ users: [{ id: 'u1', login: 'jdoe', displayName: 'Jane Doe' }] }),
    '/api/admin/groups': () => json({ groups: [{ id: 'g1', name: 'Janitors' }] }),
    '/api/admin/applications': () => json({ applications: [{ id: 'a1', name: 'Jane tracker' }, { id: 'a2', name: 'Payroll' }] }),
    '/api/admin/targets': () => json({ targets: [{ id: 't1', name: 'Entra', enabled: true }, { id: 't2', name: 'Entra old', enabled: false }] }),
    '/api/admin/sources': () => json({ sources: [{ id: 's1', name: 'Corp AD', enabled: true }] }),
    '/api/admin/person-sources': () => json({ sources: [{ id: 'ps1', name: 'HR feed', enabled: true }] }),
    'POST /api/admin/targets/t1/runs': () => json({ jobId: 'j1' }, 202),
    'POST /api/admin/sources/s1/run': () => json({ id: 'r1' }, 202),
    'POST /api/admin/person-sources/ps1/run': () => json({ id: 'r9' }, 202),
  };
  vi.restoreAllMocks();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET') requests.push(url);
    else writes.push(`${method} ${url}`);
    const answer = answers[method === 'GET' ? url.split('?')[0]! : `${method} ${url}`];
    return answer ? answer() : json({}, 404);
  });
});

function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
}

const renderPalette = () =>
  render(
    <MemoryRouter initialEntries={['/admin']}>
      <CommandPalette />
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

const open = async () => {
  await userEvent.keyboard('{Control>}k{/Control}');
  return screen.findByRole('combobox', { name: 'Search the console' });
};

describe('the console search', () => {
  it('opens on Ctrl+K and lists the pages the reader may open', async () => {
    granted.add('directory.read');
    renderPalette();
    await open();
    const options = screen.getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['Overview', 'UsersDirectory', 'GroupsDirectory', 'Org unitsDirectory']);
  });

  it('opens from its button', async () => {
    renderPalette();
    await userEvent.click(screen.getByRole('button', { name: /Search/ }));
    expect(await screen.findByRole('combobox')).toHaveFocus();
  });

  it('filters pages as the reader types, and Enter opens the first', async () => {
    granted.add('directory.read');
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'gro');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/admin/groups'));
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('closes when the page chosen is the one already open', async () => {
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'overview{Enter}');
    await waitFor(() => expect(screen.queryByRole('combobox')).not.toBeInTheDocument());
    expect(screen.getByTestId('where')).toHaveTextContent('/admin');
  });

  it('searches every kind of record the reader may read', async () => {
    for (const permission of ['identity.read', 'directory.read', 'access.read', 'provision.read']) granted.add(permission);
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'jan');

    const people = await screen.findByRole('group', { name: 'People' });
    expect(within(people).getByRole('option')).toHaveTextContent('Jane Doejane@acme.test');
    expect(within(screen.getByRole('group', { name: 'Accounts' })).getByRole('option')).toHaveTextContent('Jane Doejdoe');
    expect(within(screen.getByRole('group', { name: 'Groups' })).getByRole('option')).toHaveTextContent('Janitors');
    // Filtered here: Payroll does not match.
    expect(within(screen.getByRole('group', { name: 'Applications' })).getAllByRole('option')).toHaveLength(1);
    // No target matches, so the heading is not shown.
    expect(screen.queryByRole('group', { name: 'Target systems' })).not.toBeInTheDocument();

    await userEvent.click(within(people).getByRole('option'));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/admin/people/p1'));
  });

  it('asks only for what the reader holds the permission to list', async () => {
    granted.add('access.read');
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'pay');
    await screen.findByRole('group', { name: 'Applications' });
    expect(requests.map((url) => url.split('?')[0])).toEqual(['/api/admin/applications']);
  });

  it('moves through results with the arrow keys', async () => {
    granted.add('directory.read');
    renderPalette();
    const input = await open();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(input).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[2]!.id);
    await userEvent.keyboard('{ArrowUp}{ArrowUp}{ArrowUp}');
    // Wraps to the last.
    expect(screen.getAllByRole('option').at(-1)).toHaveAttribute('aria-selected', 'true');
  });

  it('says so when nothing matches, and when the search fails', async () => {
    granted.add('directory.read');
    answers['/api/admin/users'] = () => json({ users: [] });
    answers['/api/admin/groups'] = () => json({ groups: [] });
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'zzz');
    expect(await screen.findByText('No results for "zzz"')).toBeInTheDocument();

    answers['/api/admin/users'] = () => json({ title: 'Broken', status: 500 }, 500);
    answers['/api/admin/groups'] = () => json({ title: 'Broken', status: 500 }, 500);
    await userEvent.type(input, 'z');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Search failed. Try again.'));
  });

  it('offers the create forms the reader may submit', async () => {
    for (const permission of ['identity.write', 'directory.write', 'access.manage', 'provision.manage', 'sync.manage']) granted.add(permission);
    renderPalette();
    const input = await open();
    // Nothing is offered before a letter is typed.
    expect(screen.queryByRole('group', { name: 'Actions' })).not.toBeInTheDocument();

    await userEvent.type(input, 'new');
    const actions = screen.getByRole('group', { name: 'Actions' });
    expect(within(actions).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Add someonePeople',
      'New groupGroups',
      'New targetTarget systems',
      'New directory sourceSources',
      'New HR feedSources',
    ]);

    await userEvent.clear(input);
    await userEvent.type(input, 'catalog{Enter}');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/admin/applications?add=catalog'));
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(writes).toEqual([]);
  });

  it('hides every action the reader lacks the permission for', async () => {
    for (const permission of ['directory.read', 'access.read', 'provision.read', 'sync.read']) granted.add(permission);
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'new');
    expect(screen.queryByRole('group', { name: 'Actions' })).not.toBeInTheDocument();

    await userEvent.clear(input);
    await userEvent.type(input, 'entra');
    await screen.findByRole('group', { name: 'Target systems' });
    expect(screen.queryByRole('group', { name: 'Actions' })).not.toBeInTheDocument();
    // The lists only the run actions read are not asked for.
    expect(requests.map((url) => url.split('?')[0])).not.toContain('/api/admin/sources');
    expect(requests.map((url) => url.split('?')[0])).not.toContain('/api/admin/person-sources');
  });

  it('asks before it starts a run, and Cancel sends nothing', async () => {
    for (const permission of ['provision.read', 'provision.manage']) granted.add(permission);
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'entra');

    const actions = await screen.findByRole('group', { name: 'Actions' });
    // The disabled target is not offered.
    expect(within(actions).getAllByRole('option').map((option) => option.textContent)).toEqual(['Run "Entra" nowTarget system']);

    // The first result is still the record, so Enter alone opens a page.
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Entra');
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');

    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(await screen.findByRole('heading', { name: 'Run "Entra" now?' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run now' })).toHaveFocus();
    expect(writes).toEqual([]);
    expect(screen.getByTestId('where')).toHaveTextContent('/admin');

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('combobox')).toHaveValue('entra');
    expect(writes).toEqual([]);

    // Escape leaves the question too.
    await userEvent.click(within(screen.getByRole('group', { name: 'Actions' })).getByRole('option'));
    await screen.findByRole('heading', { name: 'Run "Entra" now?' });
    await userEvent.keyboard('{Escape}');
    expect(await screen.findByRole('combobox')).toBeInTheDocument();
    expect(writes).toEqual([]);
  });

  it('starts the run once confirmed, and opens where it is reported', async () => {
    for (const permission of ['provision.read', 'provision.manage']) granted.add(permission);
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'run');
    await userEvent.click(await screen.findByRole('option', { name: /Run "Entra" now/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Run now' }));

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/admin/targets/t1/runs'));
    expect(writes).toEqual(['POST /api/admin/targets/t1/runs']);
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument();
  });

  it('runs a directory source and an HR feed for a reader who may', async () => {
    for (const permission of ['sync.read', 'sync.manage']) granted.add(permission);
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'run');
    const actions = await screen.findByRole('group', { name: 'Actions' });
    expect(within(actions).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Run "Corp AD" nowDirectory source',
      'Run "HR feed" nowHR feed',
    ]);

    await userEvent.click(within(actions).getByRole('option', { name: /HR feed/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/admin/person-import-runs/r9'));
    expect(writes).toEqual(['POST /api/admin/person-sources/ps1/run']);
  });

  it('says why a run did not start, and stays on the question', async () => {
    for (const permission of ['sync.read', 'sync.manage']) granted.add(permission);
    answers['POST /api/admin/sources/s1/run'] = () =>
      json({ title: 'Run not queued', status: 503, detail: 'The job queue is down. Start it again when the job queue is back.' }, 503);
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'corp');
    await userEvent.click(await screen.findByRole('option', { name: /Run "Corp AD" now/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Run now' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('The job queue is down.');
    expect(screen.getByRole('heading', { name: 'Run "Corp AD" now?' })).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/admin');
  });

  it('opens a found person on Access explained', async () => {
    for (const permission of ['identity.read', 'provision.read']) granted.add(permission);
    renderPalette();
    const input = await open();
    await userEvent.type(input, 'jan');
    await userEvent.click(await screen.findByRole('option', { name: /Explain access for Jane Doe/ }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/admin/people/p1/access'));
    expect(writes).toEqual([]);
  });
});
