import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Link, MemoryRouter, RouterProvider, createMemoryRouter, useNavigate } from 'react-router-dom';
import { useUnsavedGuard } from './useUnsavedGuard.js';

function Editor() {
  const [name, setName] = useState('');
  const navigate = useNavigate();
  const unsaved = useUnsavedGuard(name !== '');
  return (
    <>
      {unsaved.prompt}
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <Link to="/elsewhere">Elsewhere</Link>
      <Link to="/editor?tab=two">Second tab</Link>
      <button
        type="button"
        onClick={() => {
          unsaved.allowNextNavigation();
          navigate('/elsewhere');
        }}
      >
        Create
      </button>
    </>
  );
}

function renderRouted() {
  const router = createMemoryRouter(
    [
      { path: '/editor', element: <Editor /> },
      { path: '/elsewhere', element: <p>Elsewhere page</p> },
    ],
    { initialEntries: ['/editor'] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

describe('useUnsavedGuard', () => {
  it('lets a clean form go without asking', async () => {
    renderRouted();
    await userEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    expect(screen.getByText('Elsewhere page')).toBeInTheDocument();
  });

  it('asks before a link drops unsaved changes, and stays when told to', async () => {
    renderRouted();
    await userEvent.type(screen.getByLabelText('Name'), 'Finance');
    await userEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));

    expect(await screen.findByText('Leave without saving?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Finance');
    expect(screen.queryByText('Elsewhere page')).not.toBeInTheDocument();
  });

  it('leaves when the reader discards the changes', async () => {
    renderRouted();
    await userEvent.type(screen.getByLabelText('Name'), 'Finance');
    await userEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(await screen.findByText('Elsewhere page')).toBeInTheDocument();
  });

  it('does not ask for a tab change on the same page', async () => {
    const router = renderRouted();
    await userEvent.type(screen.getByLabelText('Name'), 'Finance');
    await userEvent.click(screen.getByRole('link', { name: 'Second tab' }));
    expect(router.state.location.search).toBe('?tab=two');
    expect(screen.queryByText('Leave without saving?')).not.toBeInTheDocument();
  });

  it('lets the page navigate on purpose after a save', async () => {
    renderRouted();
    await userEvent.type(screen.getByLabelText('Name'), 'Finance');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('Elsewhere page')).toBeInTheDocument();
  });

  it('asks the browser to confirm a reload while dirty', async () => {
    renderRouted();
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    await userEvent.type(screen.getByLabelText('Name'), 'Finance');
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  it('still renders outside a data router, with the browser prompt only', async () => {
    render(
      <MemoryRouter initialEntries={['/editor']}>
        <Editor />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText('Name'), 'Finance');
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });
});
