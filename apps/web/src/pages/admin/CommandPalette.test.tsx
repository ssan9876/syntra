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
let answers: Record<string, () => Response> = {};

beforeEach(() => {
  granted.clear();
  requests = [];
  answers = {
    '/api/admin/persons': () => json({ persons: [{ id: 'p1', givenName: 'Jane', familyName: 'Doe', businessEmail: 'jane@acme.test' }] }),
    '/api/admin/users': () => json({ users: [{ id: 'u1', login: 'jdoe', displayName: 'Jane Doe' }] }),
    '/api/admin/groups': () => json({ groups: [{ id: 'g1', name: 'Janitors' }] }),
    '/api/admin/applications': () => json({ applications: [{ id: 'a1', name: 'Jane tracker' }, { id: 'a2', name: 'Payroll' }] }),
    '/api/admin/targets': () => json({ targets: [{ id: 't1', name: 'Entra' }] }),
  };
  vi.restoreAllMocks();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    requests.push(url);
    const answer = answers[url.split('?')[0]!];
    return answer ? answer() : json({}, 404);
  });
});

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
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
});
